import './support/trap';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { createClient } from '../src/client';
import type { Internals } from '../src/client';
import { defaultSetTimer } from '../src/lifecycle';
import type { StartTicker } from '../src/lifecycle';
import type { Logger } from '../src/log';
import type { AttemptOutcome, CallResult, CloseOptions, FlushOptions, FlushResult, Stats, Transport } from '../src/types';
import { fakeClock, fakeTimers, RecordingTransport } from './support/fakes';

const NOW = 1_790_000_000_000;
const KEY = 'private-key-secret';
const base = { collectorUrl: 'https://collector.test/', apiKey: '000000000000', privateKey: KEY };
const OK: AttemptOutcome = { kind: 'success', status: 200 };
const DOWN: AttemptOutcome = { kind: 'retryable', status: 503, cause: 'status', snippet: '' };

// ---- doubles -----------------------------------------------------------------------------------

interface FakeTicker {
  ms: number;
  /** Every ref()/unref() call, in order: true for ref. */
  calls: boolean[];
  refd: boolean;
  stopped: boolean;
  fire: () => void;
}

/** The interval seam: records each timer made, its ref state, and lets a test fire a tick. */
function tickers(): { start: StartTicker; made: FakeTicker[] } {
  const made: FakeTicker[] = [];
  const start: StartTicker = (tick, ms) => {
    const t: FakeTicker = { ms, calls: [], refd: false, stopped: false, fire: tick };
    made.push(t);
    return {
      ref: () => {
        t.calls.push(true);
        t.refd = true;
      },
      unref: () => {
        t.calls.push(false);
        t.refd = false;
      },
      stop: () => {
        t.stopped = true;
      },
    };
  };
  return { start, made };
}

interface LogLine {
  level: 'warn' | 'error';
  msg: string;
  fields: Record<string, unknown> | undefined;
}

interface Tally {
  bump: () => void;
  value: () => number;
  /** Resolves once the count reaches `n`; nothing polls. */
  reach: (n: number) => Promise<void>;
}

/**
 * A wait that can never end would hang the file (the runner's pipe keeps the event loop
 * alive), so a `reach` that is not met within this long fails instead. A green run never
 * waits on it: it is a failure bound, not a pace.
 */
const NEVER_MS = 5000;

/** A count with a promise per threshold: deterministic waits instead of polling. */
function tally(): Tally {
  let value = 0;
  const waiters: { n: number; ok: () => void }[] = [];
  return {
    bump: () => {
      value++;
      for (const w of waiters.filter((x) => x.n <= value)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.ok();
      }
    },
    value: () => value,
    reach: (n) =>
      n <= value
        ? Promise.resolve()
        : new Promise<void>((ok, fail) => {
            const timer = setTimeout(() => {
              fail(new Error(`count stayed at ${String(value)}, never reached ${String(n)}`));
            }, NEVER_MS);
            timer.unref();
            waiters.push({
              n,
              ok: () => {
                clearTimeout(timer);
                ok();
              },
            });
          }),
  };
}

/** A transport that never answers and ignores the abort; `attempts` counts its calls. */
function hungTransport(): { send: Transport; attempts: Tally } {
  const attempts = tally();
  return {
    attempts,
    send: () => {
      attempts.bump();
      return new Promise<AttemptOutcome>(() => undefined);
    },
  };
}

/** Whether `p` has settled, read after `settle()`. */
function watchSettled(p: Promise<unknown>): () => boolean {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  p.then(mark, mark);
  return () => settled;
}

/** A transport the test answers by hand: each attempt waits until `answer` is called. */
function heldTransport(): { send: Transport; attempts: AbortSignal[]; attempted: (n: number) => Promise<void>; answer: (o: AttemptOutcome) => void } {
  const waiting: ((o: AttemptOutcome) => void)[] = [];
  const attempts: AbortSignal[] = [];
  const count = tally();
  return {
    attempts,
    attempted: count.reach,
    send: (_req, signal) => {
      attempts.push(signal);
      count.bump();
      return new Promise<AttemptOutcome>((resolve) => {
        waiting.push(resolve);
        // A well-behaved transport: an abort is no response, and that attempt is no longer waiting.
        signal.addEventListener('abort', () => {
          waiting.splice(waiting.indexOf(resolve), 1);
          resolve({ kind: 'retryable', cause: 'network', snippet: '' });
        });
      });
    },
    answer: (o) => {
      waiting.shift()?.(o);
    },
  };
}

function rig(options: Record<string, unknown> = {}, internals: Internals = {}) {
  const clock = fakeClock(NOW);
  const lines: LogLine[] = [];
  const logger: Logger = {
    warn: (msg, fields) => lines.push({ level: 'warn', msg, fields }),
    error: (msg, fields) => lines.push({ level: 'error', msg, fields }),
  };
  const flushes: FlushResult[] = [];
  const flushed = tally();
  const timers = fakeTimers(clock);
  const t = tickers();
  const recording = new RecordingTransport();
  let accepted = 0;
  let callDrops = 0;
  const client = createClient(
    {
      ...base,
      logger,
      onFlush: (f: FlushResult) => {
        flushes.push(f);
        flushed.bump();
      },
      ...options,
    },
    {
      clock: clock.now,
      random: (n) => new Uint8Array(n).fill(0x33),
      transport: recording.send,
      jitter: () => 0,
      sleep: () => Promise.resolve(),
      ticker: t.start,
      setTimer: timers.set,
      ...internals,
    },
  );
  const count = (r: CallResult): CallResult => {
    if (r.accepted) accepted++;
    else callDrops++;
    return r;
  };
  return {
    client,
    clock,
    timers,
    lines,
    flushes,
    /** Resolves once onFlush has seen `n` flushes. */
    flushed: flushed.reach,
    made: t.made,
    recording,
    /** Tallies a verb result made outside `track`. */
    note: count,
    /** A track with its own deviceId, so each call is its own request. */
    track: (i = 0): CallResult => count(client.track('a_b', {}, { deviceId: `d${String(i)}` })),
    accepted: () => accepted,
    callDrops: () => callDrops,
  };
}

type Rig = ReturnType<typeof rig>;

/** Every accepted call is sent, rejected, abandoned, dropped at flush time, pending or buffered. */
function assertConserved(r: Rig): void {
  const s: Stats = r.client.stats();
  const drops = Object.values(s.droppedCalls).reduce<number>((a, b) => a + b, 0);
  const flushTime = drops - r.callDrops();
  assert.equal(s.sentCalls + s.rejectedCalls + s.abandonedCalls + flushTime + s.pendingCalls + s.bufferedCalls, r.accepted());
}

/**
 * The real-network tests only: a socket closing is an event of the kernel, not of the SDK,
 * and an open socket keeps the event loop alive, so a missing close would hang instead of fail.
 */
async function within<T>(p: Promise<T>, what: string, ms = 3000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_ok, fail) => {
    timer = setTimeout(() => {
      fail(new Error(`timed out waiting for: ${what}`));
    }, ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Lets every queued promise job and one macrotask run. */
function settle(): Promise<void> {
  return new Promise<void>((ok) => setImmediate(ok));
}

function only<T>(list: readonly T[]): T {
  assert.equal(list.length, 1);
  const [x] = list;
  assert.ok(x !== undefined);
  return x;
}

// ---- real HTTP ----------------------------------------------------------------------------------

interface Server {
  url: string;
  open: () => number;
  /** Resolves once the server holds no open connection (on the sockets' close events). */
  quiet: () => Promise<void>;
  hits: () => number;
  setStatus: (s: number) => void;
}

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

async function startServer(status = 200): Promise<Server> {
  let answer = status;
  let hits = 0;
  const open = new Set<Socket>();
  let onQuiet: (() => void)[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits++;
      res.writeHead(answer);
      res.end('1');
    });
  });
  server.on('connection', (s) => {
    open.add(s);
    s.on('close', () => {
      open.delete(s);
      if (open.size > 0) return;
      const waiting = onQuiet;
      onQuiet = [];
      for (const ok of waiting) ok();
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`,
    open: () => open.size,
    quiet: () =>
      open.size === 0
        ? Promise.resolve()
        : new Promise<void>((ok) => {
            onQuiet.push(ok);
          }),
    hits: () => hits,
    setStatus: (s) => {
      answer = s;
    },
  };
}

/** Ref'd timers alive now (unref'd ones are not listed). */
function refdTimers(): number {
  // Node ≥17.3; @types/node 18 does not declare it.
  const info = (process as unknown as { getActiveResourcesInfo: () => string[] }).getActiveResourcesInfo();
  return info.filter((x) => x === 'Timeout').length;
}

// ---- the automatic flush timer ---------------------------------------------------------------

describe('the automatic flush timer', () => {
  test('one interval of flushInterval ms is made at construction, never more', () => {
    const t = tickers();
    assert.equal(t.made.length, 0);
    const client = createClient(base, { ticker: t.start, transport: new RecordingTransport().send });
    assert.equal(t.made.length, 1);
    assert.equal(only(t.made).ms, 10_000, 'the default flushInterval');
    for (let i = 0; i < 300; i++) client.track('a_b');
    assert.equal(t.made.length, 1);
  });

  test('no timer when flushInterval is 0, in fixture mode (autoFlush: false), or when disabled', () => {
    for (const [options, internals] of [
      [{ flushInterval: 0 }, {}],
      [{}, { autoFlush: false }],
      [{ disabled: true }, {}],
    ] as const) {
      const t = tickers();
      createClient({ ...base, ...options }, { ticker: t.start, transport: new RecordingTransport().send, ...internals });
      assert.equal(t.made.length, 0, JSON.stringify([options, internals]));
    }
  });

  test('ref only while calls are buffered or pending: empty, buffered, flushed, pending, then sent', async () => {
    const outcomes = [DOWN];
    const r = rig({ retryMaxAttempts: 1 }, { transport: () => Promise.resolve(outcomes.shift() ?? OK) });
    const t = only(r.made);
    assert.equal(t.refd, false, 'empty: unref');
    r.track();
    assert.equal(t.refd, true, 'buffered: ref');
    r.track();
    assert.deepEqual(t.calls, [true], 'a second call changes nothing: no ref() per call');
    const first = await r.client.flush();
    assert.equal(first.pending, 1, 'the first request failed');
    assert.equal(t.refd, true, 'pending after a failure: ref');
    const second = await r.client.flush();
    assert.equal(second.sent, 1, 'one request: both calls share an envelope');
    assert.equal(t.refd, false, 'sent: unref');
    assert.deepEqual(t.calls, [true, false]);
  });

  test('an abandoned request unrefs too', async () => {
    const r = rig({ retryMaxAttempts: 10 }, { transport: () => Promise.resolve(DOWN) });
    const t = only(r.made);
    r.track();
    assert.equal(t.refd, true);
    assert.equal((await r.client.flush()).abandoned, 1);
    assert.equal(t.refd, false);
  });

  test('a tick with nothing buffered or pending flushes nothing', async () => {
    const r = rig();
    only(r.made).fire();
    await settle();
    assert.equal(r.flushes.length, 0);
  });

  test('a tick flushes what is buffered; an automatic flush is an ordinary flush reported through onFlush', async () => {
    const r = rig();
    r.track(1);
    r.track(2);
    only(r.made).fire();
    await r.flushed(1);
    assert.equal(only(r.flushes).sent, 2);
    assert.equal(r.recording.requests.length, 2);
    await settle(); // onFlush runs inside the flush; the ref follows once the run ends
    assert.equal(only(r.made).refd, false);
  });

  test('a tick retries what is pending, oldest first', async () => {
    const outcomes = [DOWN];
    const r = rig({ retryMaxAttempts: 1 }, { transport: () => Promise.resolve(outcomes.shift() ?? OK) });
    r.track();
    assert.equal((await r.client.flush()).pending, 1);
    only(r.made).fire();
    await r.flushed(2);
    assert.equal(r.flushes[1]?.sent, 1);
    await settle(); // onFlush runs inside the flush; the ref follows once the run ends
    assert.equal(only(r.made).refd, false);
  });

  test('ticks while an automatic flush runs queue no second flush', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send });
    r.track();
    const t = only(r.made);
    t.fire();
    await held.attempted(1);
    t.fire();
    t.fire();
    held.answer(OK);
    await r.flushed(1);
    await settle();
    assert.equal(r.flushes.length, 1);
  });

  test('an automatic flush serialises with an explicit one', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send });
    r.track(1);
    only(r.made).fire();
    await held.attempted(1);
    r.track(2);
    let explicitDone = false;
    const explicit = r.client.flush().then((f) => {
      explicitDone = true;
      return f;
    });
    await settle();
    assert.equal(explicitDone, false, 'the explicit flush waits for the running automatic one');
    assert.equal(held.attempts.length, 1, 'and does not overlap it');
    held.answer(OK);
    await held.attempted(2);
    held.answer(OK);
    assert.equal((await explicit).sent, 1);
    assert.deepEqual(
      r.flushes.map((f) => f.sent),
      [1, 1],
    );
  });
});

describe('flushAt', () => {
  test('reaching flushAt triggers exactly one flush, which takes everything buffered when it starts', async () => {
    const r = rig({ flushInterval: 0 });
    for (let i = 0; i < 250; i++) r.client.track('a_b');
    await r.flushed(1);
    await settle();
    assert.equal(r.flushes.length, 1);
    assert.equal(only(r.flushes).sent, 3, '250 equal-envelope tracks: 100 + 100 + 50');
    assert.equal(r.recording.requests.length, 3);
  });

  test('calls that reach flushAt while a flush runs start the next flush by themselves when it ends', async () => {
    const held = heldTransport();
    const r = rig({ flushInterval: 0, flushAt: 3 }, { transport: held.send });
    for (let i = 0; i < 3; i++) r.client.track('a_b');
    await held.attempted(1);
    for (let i = 0; i < 3; i++) r.client.track('a_b');
    await settle();
    assert.equal(held.attempts.length, 1, 'one flush at a time');
    held.answer(OK);
    await held.attempted(2);
    held.answer(OK);
    await r.flushed(2);
    assert.deepEqual(
      r.flushes.map((f) => [f.sent, f.buffered]),
      [
        [1, 3],
        [1, 0],
      ],
    );
  });

  test('after a failed flush, calls at flushAt wait for the interval: no back-to-back flushes against a down collector', async () => {
    const held = heldTransport();
    const r = rig({ flushAt: 3, retryMaxAttempts: 1 }, { transport: held.send });
    for (let i = 0; i < 3; i++) r.client.track('a_b');
    await held.attempted(1);
    for (let i = 0; i < 3; i++) r.client.track('a_b');
    held.answer(DOWN);
    await r.flushed(1);
    await settle();
    assert.equal(held.attempts.length, 1, 'no re-trigger while a request is pending');
    only(r.made).fire();
    await held.attempted(2);
    held.answer(OK);
    await held.attempted(3);
    held.answer(OK);
    await r.flushed(2);
    assert.deepEqual([r.flushes[1]?.sent, r.flushes[1]?.pending], [2, 0]);
  });

  test('with requests pending, crossing flushAt starts no flush; the next interval tick does', async () => {
    const held = heldTransport();
    const r = rig({ flushAt: 3, retryMaxAttempts: 1 }, { transport: held.send });
    r.track(0);
    const first = r.client.flush();
    await held.attempted(1);
    held.answer(DOWN);
    assert.equal((await first).pending, 1);
    for (let i = 1; i <= 6; i++) r.track(i);
    await settle();
    assert.equal(held.attempts.length, 1, 'six calls past flushAt, no flush: the collector is down');
    only(r.made).fire();
    await held.attempted(2);
    assert.equal(r.client.stats().bufferedCalls, 0, 'the tick flushes everything buffered');
  });

  test('with nothing pending, crossing flushAt still flushes at once', async () => {
    const r = rig({ flushAt: 3 });
    r.track(1);
    r.track(2);
    await settle();
    assert.equal(r.flushes.length, 0);
    r.track(3);
    await r.flushed(1);
    assert.equal(only(r.flushes).sent, 3);
  });

  test('below flushAt nothing is sent; flushAt 0 and fixture mode never trigger', async () => {
    const below = rig({ flushAt: 5 });
    for (let i = 0; i < 4; i++) below.client.track('a_b');
    const off = rig({ flushAt: 0 });
    const fixture = rig({ flushAt: 1 }, { autoFlush: false });
    for (let i = 0; i < 200; i++) {
      off.client.track('a_b');
      fixture.client.track('a_b');
    }
    await settle();
    assert.deepEqual([below.flushes.length, off.flushes.length, fixture.flushes.length], [0, 0, 0]);
  });
});

// ---- the buffer bound --------------------------------------------------------------------------

describe('maxBufferedCalls', () => {
  test('flood: 1,000 tracks into a bound of 100 drop the newest 900 as buffer_full, logged once, conserved', async () => {
    for (const internals of [{ autoFlush: false }, {}]) {
      const r = rig({ maxBufferedCalls: 100 }, internals);
      const codes = new Map<string, number>();
      for (let i = 0; i < 1000; i++) {
        const res = r.track(i);
        const code = res.accepted ? 'accepted' : res.error.code;
        codes.set(code, (codes.get(code) ?? 0) + 1);
      }
      assert.deepEqual([...codes], [['accepted', 100], ['buffer_full', 900]]);
      assert.equal(r.client.stats().droppedCalls.buffer_full, 900);
      assert.equal(r.lines.filter((l) => l.fields?.['code'] === 'buffer_full').length, 1, 'rate-limited');
      assertConserved(r);
      await r.client.flush();
      const sent = r.recording.requests.map((q) => (q.body as { cid_std: string }).cid_std);
      assert.deepEqual(sent, Array.from({ length: 100 }, (_, i) => `d${String(i)}`), 'the oldest 100 are kept');
      assertConserved(r);
      await r.client.close();
    }
  });

  test('the bound counts the calls inside pending requests', async () => {
    const r = rig({ maxBufferedCalls: 3, retryMaxAttempts: 1 }, { transport: () => Promise.resolve(DOWN), autoFlush: false });
    r.track(1);
    r.track(2);
    assert.equal((await r.client.flush()).pending, 2);
    assert.equal(r.client.stats().pendingCalls, 2);
    assert.equal(r.track(3).accepted, true, '2 pending + 0 buffered < 3');
    const full = r.track(4);
    assert.equal(full.accepted ? 'accepted' : full.error.code, 'buffer_full', '2 pending + 1 buffered = 3');
    assertConserved(r);
  });
});

// ---- close ---------------------------------------------------------------------------------------

describe('close()', () => {
  test('after close every verb returns closed, counted and logged (rate-limited), with nothing drawn', async () => {
    let drawn = 0;
    const random = (n: number): Uint8Array => {
      drawn += n;
      return new Uint8Array(n);
    };
    const r = rig({}, { random });
    r.track(1);
    await r.client.close();
    const before = r.lines.length;
    const results = [
      r.track(2),
      r.note(r.client.track('Bad Name')),
      r.note(r.client.identify('u')),
      r.note(r.client.groupIdentify('company', 'acme')),
      r.note(r.client.groupLink('u', 'company', 'acme')),
      r.note(r.client.groupUnlink('u', 'company', 'acme')),
      r.note(r.client.deleteUserProfile('u')),
      r.note(r.client.deleteGroupProfile('company', 'acme')),
    ];
    for (const res of results) assert.equal(res.accepted ? 'accepted' : res.error.code, 'closed');
    assert.deepEqual(
      results.map((x) => (x.accepted ? '' : x.error.verb)),
      ['track', 'track', 'identify', 'groupIdentify', 'groupLink', 'groupUnlink', 'deleteUserProfile', 'deleteGroupProfile'],
    );
    assert.equal(drawn, 10, 'only the accepted call before close drew its id; the closed calls drew nothing');
    assert.deepEqual(r.client.stats().droppedCalls, { closed: 8 });
    const closedLines = (): LogLine[] => r.lines.slice(before).filter((l) => l.fields?.['code'] === 'closed');
    assert.equal(closedLines().length, 1, 'one line per throttle window');
    assert.equal(r.lines.length, before + 1);
    assert.equal(closedLines()[0]?.level, 'warn');
    assertConserved(r);
    r.clock.advance(10_000);
    r.note(r.client.track('a_b'));
    assert.equal(closedLines().length, 2, 'the next window prints again');
    assert.equal(closedLines()[1]?.fields?.['suppressed'], 7);
    assert.equal(r.client.stats().droppedCalls.closed, 9);
    assertConserved(r);
  });

  test('close flushes what is left, stops the timer and resolves with the final flush', async () => {
    const r = rig();
    r.track(1);
    const res = await r.client.close();
    assert.equal(res.sent, 1);
    assert.ok(Object.isFrozen(res));
    assert.equal(only(r.flushes), res, 'one frozen result, the one onFlush saw');
    assert.equal(only(r.made).stopped, true);
  });

  test('a second close retries what is pending; a concurrent double close sends once', async () => {
    const outcomes = [DOWN];
    const r = rig({ retryMaxAttempts: 1 }, { transport: () => Promise.resolve(outcomes.shift() ?? OK) });
    r.track();
    const first = await r.client.close();
    assert.deepEqual([first.sent, first.pending], [0, 1]);
    const second = await r.client.close();
    assert.deepEqual([second.sent, second.pending], [1, 0]);

    const c = rig();
    c.track();
    const [a, b] = await Promise.all([c.client.close(), c.client.close()]);
    assert.equal(a.sent + b.sent, 1);
    assert.equal(c.recording.requests.length, 1);
  });

  test('a transport that hangs and ignores the abort: close resolves at timeoutMs with pending 1, and the cut attempt counts nowhere', async () => {
    let mode: 'hang' | 'ok' = 'hang';
    const attempts = tally();
    const transport: Transport = () => {
      attempts.bump();
      return mode === 'hang' ? new Promise<AttemptOutcome>(() => undefined) : Promise.resolve(OK);
    };
    const r = rig({}, { transport, autoFlush: false });
    r.track();
    const closing = r.client.close({ timeoutMs: 50 });
    const settled = watchSettled(closing);
    await attempts.reach(1);
    r.timers.advance(49);
    await settle();
    assert.equal(settled(), false, 'not before the deadline');
    r.timers.advance(1);
    const res = await closing;
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 1, 0]);
    assert.equal(r.client.stats().retries, 0);
    mode = 'ok';
    const again = await r.client.close();
    assert.equal(again.sent, 1);
    assert.equal(attempts.value(), 2);
    assert.equal(r.client.stats().retries, 0, 'had the cut attempt counted, the send would be a retry');
  });

  test('close with an already aborted signal sends nothing and reports what is buffered', async () => {
    const r = rig();
    r.track();
    const ac = new AbortController();
    ac.abort();
    const res = await r.client.close({ signal: ac.signal });
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 0, 1]);
    assert.equal(r.recording.requests.length, 0);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  });

  test('timeoutMs 0 is a deadline already past: nothing reaches the wire, the calls stay buffered', async () => {
    const r = rig({}, { autoFlush: false });
    r.track();
    const res = await r.client.close({ timeoutMs: 0 });
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 0, 1]);
    assert.equal(r.recording.requests.length, 0);
  });

  test('close with a signal that aborts mid-attempt resolves pending, and leaves no listener behind', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send, autoFlush: false });
    r.track();
    const ac = new AbortController();
    const closing = r.client.close({ signal: ac.signal });
    await held.attempted(1);
    ac.abort();
    const res = await closing;
    assert.deepEqual([res.sent, res.pending], [0, 1]);
    assert.equal(r.client.stats().retries, 0);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    const quiet = new AbortController();
    const second = r.client.close({ signal: quiet.signal, timeoutMs: 10 });
    await held.attempted(2);
    assert.equal(r.timers.armed(), 1);
    held.answer(OK);
    assert.equal((await second).sent, 1);
    assert.equal(getEventListeners(quiet.signal, 'abort').length, 0, 'removed when close resolves without an abort');
    assert.equal(r.timers.armed(), 0, 'and the deadline is cancelled');
  });

  test('close without a deadline lets a running automatic flush finish: its attempt is neither cut nor sent twice', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send });
    r.track();
    only(r.made).fire();
    await held.attempted(1);
    const closing = r.client.close();
    await settle();
    assert.equal(held.attempts[0]?.aborted, false, 'the automatic flush keeps its attempt');
    held.answer(OK);
    const res = await closing;
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 0, 0], 'close found nothing left to send');
    assert.equal(held.attempts.length, 1, 'one attempt in all: the request was not sent again');
    assert.deepEqual(
      r.flushes.map((f) => [f.sent, f.pending]),
      [
        [1, 0],
        [0, 0],
      ],
    );
  });

  test('close cuts a running automatic flush when its own deadline passes', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send });
    r.track();
    only(r.made).fire();
    await held.attempted(1);
    const closing = r.client.close({ timeoutMs: 30 });
    await settle();
    const cut = (): boolean | undefined => held.attempts[0]?.aborted;
    assert.equal(cut(), false, 'not cut before the deadline');
    r.timers.advance(30);
    const res = await closing;
    assert.equal(cut(), true, 'cut at close’s deadline');
    assert.deepEqual([res.sent, res.pending], [0, 1]);
    assert.equal(held.attempts.length, 1, 'close’s own flush ended at the same deadline, before the wire');
    assert.equal(r.client.stats().retries, 0, 'the cut automatic attempt counts nowhere');
  });

  test('an automatic flush that close cut before it ran is still reported to onFlush: sent 0, its calls buffered', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send });
    r.track(1);
    const hostFlush = r.client.flush();
    await held.attempted(1);
    r.track(2);
    only(r.made).fire();
    const closing = r.client.close();
    await r.flushed(1);
    held.answer(OK);
    assert.equal((await hostFlush).sent, 1);
    await held.attempted(2);
    held.answer(OK);
    const res = await closing;
    assert.deepEqual([res.sent, res.pending, res.buffered], [1, 0, 0]);
    assert.deepEqual(
      r.flushes.map((f) => [f.sent, f.pending, f.buffered]),
      [
        [0, 1, 1],
        [1, 0, 1],
        [1, 0, 0],
      ],
      'the cut automatic flush, the host flush, then close: call 2 shows as buffered twice and is sent once',
    );
    assert.equal(r.client.stats().sentCalls, 2);
  });

  test('a flush queued behind a running one still observes close’s deadline', async () => {
    const hung = hungTransport();
    const r = rig({}, { transport: hung.send, autoFlush: false });
    r.track(1);
    const hostFlush = watchSettled(r.client.flush());
    await hung.attempts.reach(1);
    r.track(2);
    const closing = r.client.close({ timeoutMs: 30 });
    const closed = watchSettled(closing);
    await settle();
    assert.equal(closed(), false, 'close waits for its deadline');
    r.timers.advance(30);
    const res = await closing;
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 1, 1]);
    assert.equal(hung.attempts.value(), 1, 'close never reached the wire');
    await settle();
    assert.equal(hostFlush(), false, 'the host flush is still on its hung attempt: close resolved without it');
  });

  test('an already aborted signal resolves close at once, even queued behind a hung flush', async () => {
    const hung = hungTransport();
    const r = rig({}, { transport: hung.send, autoFlush: false });
    r.track(1);
    const hostFlush = watchSettled(r.client.flush());
    await hung.attempts.reach(1);
    const ac = new AbortController();
    ac.abort();
    const res = await r.client.close({ signal: ac.signal });
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 1, 0]);
    await settle();
    assert.equal(hostFlush(), false, 'the host flush is still on its hung attempt: close resolved without it');
  });

  test('close with a signal whose methods throw does not watch it and still resolves with the flush', async () => {
    const signal = {
      aborted: false,
      addEventListener: () => {
        throw new Error('add');
      },
      removeEventListener: () => {
        throw new Error('remove');
      },
    };
    const r = rig({}, { autoFlush: false });
    r.track();
    const res = await r.client.close({ signal } as unknown as CloseOptions);
    assert.equal(res.sent, 1);
    // A signal that adds fine but breaks on removal (after close resolved) is also survived.
    let listener: (() => void) | undefined;
    const removeBreaks = {
      aborted: false,
      addEventListener: (_type: string, fn: () => void) => {
        listener = fn;
      },
      removeEventListener: () => {
        throw new Error('remove');
      },
    };
    const r2 = rig({}, { autoFlush: false });
    r2.track();
    const res2 = await r2.client.close({ signal: removeBreaks } as unknown as CloseOptions);
    assert.equal(res2.sent, 1);
    assert.equal(typeof listener, 'function');
  });

  test('disabled + close sends nothing', async () => {
    const r = rig({ disabled: true });
    assert.equal(r.track().accepted, true);
    const res = await r.client.close();
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 0, 0]);
    assert.equal(r.recording.requests.length, 0);
    assert.equal(r.made.length, 0);
  });

  test('bad options are logged and ignored; close still resolves and never throws', async () => {
    const hostile = {};
    Object.defineProperty(hostile, 'timeoutMs', {
      get() {
        throw new Error('boom');
      },
    });
    const warnings: string[] = [];
    const onWarning = (w: Error): void => {
      warnings.push(w.name);
    };
    process.on('warning', onWarning);
    try {
      const bad: unknown[] = [{ timeoutMs: Number.NaN }, { timeoutMs: -1 }, { timeoutMs: '5' }, { signal: {} }, 'nope', hostile];
      for (const opts of bad) {
        const r = rig({}, { autoFlush: false });
        r.track();
        const res = await r.client.close(opts as CloseOptions);
        assert.equal(res.sent, 1, JSON.stringify(opts));
        assert.equal(r.lines.filter((l) => l.fields?.['code'] === 'invalid_close_options').length, 1, JSON.stringify(opts));
      }
      // The real default timer: a fake one could not overflow.
      const big = rig({}, { autoFlush: false, setTimer: defaultSetTimer });
      big.track();
      assert.equal((await big.client.close({ timeoutMs: 2 ** 40 })).sent, 1);
      assert.equal((await big.client.close({ timeoutMs: Number.POSITIVE_INFINITY })).sent, 0);
      assert.equal(big.lines.length, 0, 'a huge or infinite deadline is no error');
      await settle();
      assert.deepEqual(warnings, [], 'no TimeoutOverflowWarning');
    } finally {
      process.off('warning', onWarning);
    }
  });
});

// ---- flush with a deadline ---------------------------------------------------------------------

describe('flush({ timeoutMs, signal })', () => {
  test('against a transport that hangs and ignores the abort it resolves at timeoutMs with pending 1; the cut attempt counts nowhere', async () => {
    let mode: 'hang' | 'ok' = 'hang';
    const attempts = tally();
    const transport: Transport = () => {
      attempts.bump();
      return mode === 'hang' ? new Promise<AttemptOutcome>(() => undefined) : Promise.resolve(OK);
    };
    const r = rig({}, { transport, autoFlush: false });
    r.track(1);
    const flushing = r.client.flush({ timeoutMs: 50 });
    const settled = watchSettled(flushing);
    await attempts.reach(1);
    r.timers.advance(49);
    await settle();
    assert.equal(settled(), false, 'not before the deadline');
    r.timers.advance(1);
    const res = await flushing;
    assert.deepEqual([res.sent, res.rejected, res.abandoned, res.pending, res.buffered], [0, 0, 0, 1, 0]);
    assert.deepEqual(res.failures, []);
    assert.equal(r.client.stats().retries, 0);
    assert.equal(r.timers.armed(), 0, 'the deadline timer is gone once flush resolves');
    // The client stays open: unlike close, a flush deadline stops nothing.
    assert.equal(r.track(2).accepted, true);
    mode = 'ok';
    const again = await r.client.flush();
    assert.deepEqual([again.sent, again.pending, again.buffered], [2, 0, 0]);
    assert.equal(r.client.stats().retries, 0, 'had the cut attempt counted, the resend would be a retry');
    assertConserved(r);
  });

  test('a signal that aborts mid-attempt resolves it pending, and leaves no listener behind', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send, autoFlush: false });
    r.track();
    const ac = new AbortController();
    const flushing = r.client.flush({ signal: ac.signal });
    await held.attempted(1);
    ac.abort();
    const res = await flushing;
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 1, 0]);
    assert.equal(held.attempts[0]?.aborted, true, 'the attempt itself is aborted');
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    assertConserved(r);
  });

  test('a flush queued behind a running one observes its own deadline', async () => {
    const hung = hungTransport();
    const r = rig({}, { transport: hung.send, autoFlush: false });
    r.track(1);
    const first = watchSettled(r.client.flush());
    await hung.attempts.reach(1);
    r.track(2);
    const queued = r.client.flush({ timeoutMs: 30 });
    const done = watchSettled(queued);
    await settle();
    assert.equal(done(), false, 'it waits for its deadline');
    r.timers.advance(30);
    const res = await queued;
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 1, 1]);
    assert.equal(hung.attempts.value(), 1, 'the queued flush never reached the wire');
    await settle();
    assert.equal(first(), false, 'the running flush is not cut by another flush’s deadline');
  });

  test('timeoutMs 0 sends nothing: the calls stay buffered', async () => {
    const r = rig({}, { autoFlush: false });
    r.track();
    const res = await r.client.flush({ timeoutMs: 0 });
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 0, 1]);
    assert.equal(r.recording.requests.length, 0);
    assert.equal((await r.client.flush()).sent, 1);
  });

  test('no argument, undefined, null or {}: no deadline timer, the flush runs to its end as before', async () => {
    const given: unknown[] = ['no argument', undefined, null, {}, { timeoutMs: null, signal: undefined }];
    for (const opts of given) {
      const held = heldTransport();
      const r = rig({}, { transport: held.send, autoFlush: false });
      r.track();
      const flushing = opts === 'no argument' ? r.client.flush() : r.client.flush(opts as FlushOptions);
      await held.attempted(1);
      assert.equal(r.timers.armed(), 0, JSON.stringify(opts));
      assert.equal(held.attempts[0]?.aborted, false);
      held.answer(OK);
      assert.equal((await flushing).sent, 1);
      assert.equal(r.lines.length, 0);
    }
  });

  test('bad options are logged once as invalid_flush_options and ignored; flush still sends and never rejects', async () => {
    const hostile = {};
    Object.defineProperty(hostile, 'signal', {
      get() {
        throw new Error('boom');
      },
    });
    const bad: unknown[] = [{ timeoutMs: Number.NaN }, { timeoutMs: -1 }, { timeoutMs: '5' }, { signal: {} }, 'nope', hostile];
    for (const opts of bad) {
      const r = rig({}, { autoFlush: false });
      r.track();
      const res = await r.client.flush(opts as FlushOptions);
      assert.equal(res.sent, 1, JSON.stringify(opts));
      const codes = r.lines.map((l) => l.fields?.['code']);
      assert.deepEqual(codes, ['invalid_flush_options'], JSON.stringify(opts));
    }
  });

  test('close after a flush deadline still sends what the cut flush left pending', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send, autoFlush: false });
    r.track();
    const flushing = r.client.flush({ timeoutMs: 10 });
    await held.attempted(1);
    r.timers.advance(10);
    assert.equal((await flushing).pending, 1);
    const closing = r.client.close();
    await held.attempted(2);
    held.answer(OK);
    const res = await closing;
    assert.deepEqual([res.sent, res.pending, res.buffered], [1, 0, 0]);
  });
});

// ---- the default transport and live handles -------------------------------------------------------

describe('handles', () => {
  test('a fresh client holds no ref’d timer; a buffered call refs exactly one; close leaves none', async () => {
    const server = await startServer();
    const baseline = refdTimers();
    const client = createClient({ ...base, collectorUrl: server.url, logger: { warn: () => undefined, error: () => undefined } });
    assert.equal(refdTimers(), baseline, 'the interval is unref’d while empty');
    client.track('a_b');
    assert.equal(refdTimers(), baseline + 1, 'ref’d while buffered');
    assert.equal((await client.flush()).sent, 1);
    assert.equal(refdTimers(), baseline, 'unref’d once sent');
    client.track('a_b');
    assert.equal((await client.close()).sent, 1);
    assert.equal(refdTimers(), baseline, 'no SDK timer after close');
    await within(server.quiet(), 'the server sees the keep-alive socket closed');
  });

  test('the default deadline timer is ref’d only while close waits, and gone when it resolves', async () => {
    const held = heldTransport();
    const r = rig({}, { transport: held.send, autoFlush: false, setTimer: defaultSetTimer });
    r.track();
    const baseline = refdTimers();
    const closing = r.client.close({ timeoutMs: 60_000 });
    await held.attempted(1);
    assert.equal(refdTimers(), baseline + 1, 'the deadline holds the process while the host awaits close');
    held.answer(OK);
    assert.equal((await closing).sent, 1);
    assert.equal(refdTimers(), baseline, 'cancelled when close resolves');
  });

  /**
   * End to end in a child process that holds nothing else: the transport never
   * settles and holds no handle, so only close's ref'd deadline keeps the child alive.
   * Unref'd, the child would exit 0 at once with nothing written.
   */
  test('a process awaiting close() against a handle-less hang lives to the deadline and gets pending 1', async () => {
    const script = `
      const { createClient } = require(${JSON.stringify(join(__dirname, '..', 'src', 'client.js'))});
      const quiet = { warn: () => undefined, error: () => undefined };
      const client = createClient(
        { collectorUrl: 'https://collector.test/', apiKey: '000000000000', privateKey: 'k', logger: quiet },
        { transport: () => new Promise(() => undefined), autoFlush: false },
      );
      client.track('a_b');
      const t0 = Date.now();
      client.close({ timeoutMs: 150 }).then((r) => {
        process.stdout.write(JSON.stringify({ took: Date.now() - t0, pending: r.pending, buffered: r.buffered, sent: r.sent }));
      });
    `;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr.on('data', (b: Buffer) => (err += b.toString()));
    const code = await new Promise<number | null>((resolve) => {
      const guard = setTimeout(() => child.kill(), 10_000);
      child.on('close', (c) => {
        clearTimeout(guard);
        resolve(c);
      });
    });
    assert.equal(err, '');
    assert.equal(code, 0);
    assert.notEqual(out, '', 'the child exited before close resolved');
    const res = JSON.parse(out) as { took: number; pending: number; buffered: number; sent: number };
    assert.deepEqual([res.sent, res.pending, res.buffered], [0, 1, 0]);
    assert.ok(res.took >= 140, `resolved at the deadline, not before: took ${String(res.took)} ms`);
  });

  test('close destroys the default transport; a second close after destroy reconnects, delivers and closes again', async () => {
    const server = await startServer(503);
    const client = createClient(
      { ...base, collectorUrl: server.url, retryMaxAttempts: 1, logger: { warn: () => undefined, error: () => undefined } },
      { autoFlush: false },
    );
    client.track('a_b');
    const first = await client.close();
    assert.equal(first.pending, 1);
    await within(server.quiet(), 'no socket after the first close');
    server.setStatus(200);
    const second = await client.close();
    assert.equal(second.sent, 1);
    assert.equal(server.hits(), 2);
    await within(server.quiet(), 'no socket after the second close');
  });

  test('close never destroys a user agent or a user transport', async () => {
    const server = await startServer();
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let agentDestroyed = 0;
    const destroyAgent = agent.destroy.bind(agent);
    agent.destroy = () => {
      agentDestroyed++;
      destroyAgent();
    };
    const withAgent = createClient(
      { ...base, collectorUrl: server.url, agent, logger: { warn: () => undefined, error: () => undefined } },
      { autoFlush: false },
    );
    withAgent.track('a_b');
    assert.equal((await withAgent.close()).sent, 1);
    assert.equal(agentDestroyed, 0);
    assert.equal(server.open(), 1, 'the user agent keeps its socket');
    destroyAgent();

    let transportDestroyed = 0;
    const userTransport = Object.assign((() => Promise.resolve(OK)) as Transport, {
      destroy: () => {
        transportDestroyed++;
      },
    });
    const r = rig({}, { transport: userTransport });
    r.track();
    await r.client.close();
    assert.equal(transportDestroyed, 0);
  });
});
