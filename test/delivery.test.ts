import './support/trap';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

import * as fc from 'fast-check';

import { buildRequests } from '../src/batch';
import type { TrackCall } from '../src/batch';
import { createClient } from '../src/client';
import type { Shahin } from '../src/client';
import { defaultSleep, Delivery, LIFETIME_ATTEMPTS } from '../src/delivery';
import type { DeliveryOptions } from '../src/delivery';
import type { Logger } from '../src/log';
import type { AttemptOutcome, CallResult, FlushResult, Stats, Transport, TrackOptions } from '../src/types';
import { fakeClock, fakeTimers, heldSleep, HeldTransport, quiet, RecordingTransport } from './support/fakes';
import type { FakeClock, ScriptedResponse } from './support/fakes';

const NOW = 1_790_000_000_000;
const base = { collectorUrl: 'https://collector.test/', apiKey: '000000000000', privateKey: 'private-key-secret' };

interface LogLine {
  level: 'warn' | 'error';
  msg: string;
  fields: Record<string, unknown> | undefined;
}

interface Rig {
  client: Shahin;
  clock: FakeClock;
  transport: RecordingTransport;
  /** Every wait the engine asked for, in order. */
  waits: number[];
  lines: LogLine[];
  /** Tracks one call; an envelope `deviceId` per call keeps each call its own request. */
  track: (name: string, options?: TrackOptions, props?: Record<string, unknown>) => CallResult;
  /** Tallies a verb result made outside `track` (another verb). */
  note: (r: CallResult) => CallResult;
  /** Calls that returned accepted / were dropped at call time. */
  accepted: () => number;
  callTimeDrops: () => number;
}

/**
 * A client on a fake clock and a scripted transport. Waits advance the clock and
 * return at once (the fixture-mode wait), and are recorded. `jitter` defaults to
 * 0 (no backoff); pass `() => 1` to see the full backoff ceiling.
 */
function rig(script: ScriptedResponse[] = [], options: Record<string, unknown> = {}, jitter: () => number = () => 0): Rig {
  const clock = fakeClock(NOW);
  const transport = new RecordingTransport(script, clock.now);
  const waits: number[] = [];
  const lines: LogLine[] = [];
  const logger: Logger = {
    warn: (msg, fields) => lines.push({ level: 'warn', msg, fields }),
    error: (msg, fields) => lines.push({ level: 'error', msg, fields }),
  };
  let accepted = 0;
  let dropped = 0;
  const client = createClient(
    // K = 1 unless a test sets it: these tests pin the strictly serial behaviour.
    { ...base, logger, maxInFlight: 1, ...options },
    {
      clock: clock.now,
      random: (n) => new Uint8Array(n).fill(0x22),
      transport: transport.send,
      jitter,
      sleep: (ms) => {
        waits.push(ms);
        clock.advance(ms);
        return Promise.resolve();
      },
      autoFlush: false,
    },
  );
  const count = (r: CallResult): CallResult => {
    if (r.accepted) accepted++;
    else dropped++;
    return r;
  };
  return {
    client,
    clock,
    transport,
    waits,
    lines,
    track: (name, opts, props) => count(client.track(name, props ?? {}, opts)),
    note: count,
    accepted: () => accepted,
    callTimeDrops: () => dropped,
  };
}

/**
 * Conservation: every accepted call is sent, rejected, abandoned, dropped at
 * flush time, pending or buffered. Call-time drops were never accepted.
 */
function assertConserved(r: Rig): void {
  const s = r.client.stats();
  const allDrops = Object.values(s.droppedCalls).reduce<number>((a, b) => a + b, 0);
  const flushTimeDrops = allDrops - r.callTimeDrops();
  const accounted = s.sentCalls + s.rejectedCalls + s.abandonedCalls + flushTimeDrops + s.pendingCalls + s.bufferedCalls;
  assert.equal(accounted, r.accepted(), `conservation: ${inspect(s)} vs ${String(r.accepted())} accepted`);
}

function counts(f: FlushResult): [number, number, number, number] {
  return [f.sent, f.rejected, f.abandoned, f.pending];
}

/** The sq of the first event of each attempt, in attempt order. */
function attemptedSq(t: RecordingTransport): number[] {
  return t.requests.map((q) => (q.body as { en: { sq: number }[] }).en[0]?.sq ?? -1);
}

const fail503: ScriptedResponse = { status: 503 };

// ---- conservation across scenarios ------------------------------------------------------------

describe('conservation law', () => {
  test('a scripted outage, then recovery: everything pending is sent first, in order', async () => {
    const r = rig([fail503, fail503, fail503, fail503], { retryMaxAttempts: 4 });
    for (let i = 1; i <= 3; i++) r.track('a_b', { deviceId: `d${String(i)}` });
    const down = await r.client.flush();
    assert.deepEqual(counts(down), [0, 0, 0, 3]);
    assertConserved(r);
    assert.deepEqual(r.client.stats().pendingCalls, 3);
    r.track('a_b', { deviceId: 'd4' });
    const up = await r.client.flush();
    assert.deepEqual(counts(up), [4, 0, 0, 0]);
    assert.deepEqual(attemptedSq(r.transport), [1, 1, 1, 1, 1, 2, 3, 4]);
    assertConserved(r);
    assert.deepEqual(r.client.stats(), {
      sentCalls: 4,
      rejectedCalls: 0,
      abandonedCalls: 0,
      droppedCalls: {},
      bufferedCalls: 0,
      pendingCalls: 0,
      pendingRequests: 0,
      retries: 4,
    });
  });

  test('10 lifetime attempts abandon a request, and a later request is then sent', async () => {
    const r = rig(Array.from({ length: 10 }, () => fail503), { retryMaxAttempts: 3 });
    r.track('a_b', { deviceId: 'd1' });
    r.track('a_b', { deviceId: 'd2' });
    const results: FlushResult[] = [];
    for (let i = 0; i < 4; i++) {
      results.push(await r.client.flush());
      assertConserved(r);
    }
    assert.deepEqual(results.map(counts), [
      [0, 0, 0, 2],
      [0, 0, 0, 2],
      [0, 0, 0, 2],
      [1, 0, 1, 0],
    ]);
    assert.deepEqual(attemptedSq(r.transport), [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2]);
    assert.deepEqual(results[3]?.failures, [
      { mode: 'e_named', status: 503, class: 'abandoned', cause: 'status', attempts: 10, calls: 1, snippet: '' },
    ]);
    const s = r.client.stats();
    assert.deepEqual([s.abandonedCalls, s.sentCalls, s.retries], [1, 1, 9]);
  });

  test('every rejection class drops the request at once, never retried; the flush goes on', async () => {
    const rejected = [400, 401, 403, 404, 413, 418, 422, 424, 302];
    const r = rig(rejected.map((status) => ({ status, body: 'nope' })), { retryMaxAttempts: 4 });
    rejected.forEach((_, i) => r.track('a_b', { deviceId: `d${String(i)}` }));
    r.track('a_b', { deviceId: 'last' });
    const res = await r.client.flush();
    assert.deepEqual(counts(res), [1, rejected.length, 0, 0]);
    assert.equal(r.transport.requests.length, rejected.length + 1, 'one attempt each');
    assert.deepEqual(res.failures.map((f) => [f.status, f.class, f.attempts]), rejected.map((s) => [s, 'rejected', 1]));
    assert.equal(r.client.stats().retries, 0);
    assertConserved(r);
  });

  test('a mixed sequence: call-time drops, a flush-time drop, rejected, pending, and calls buffered mid-flush', async () => {
    const r = rig([{ status: 400 }, fail503], { retryMaxAttempts: 1, maxRequestBytes: 700 });
    r.track('Bad Name'); // call-time drop: never accepted
    r.track('a_b', { deviceId: 'rejected' });
    r.track('a_b', { deviceId: 'pending' });
    r.track('a_b', { deviceId: 'too-big' }, { big: 'x'.repeat(600) }); // accepted, then too_large at flush
    r.track('a_b', { deviceId: 'behind' });
    r.transport.onAttempt = (k) => {
      if (k === 1) r.track('a_b', { deviceId: 'during' }); // made while the flush runs: the next flush's
    };
    const res = await r.client.flush();
    assert.deepEqual([res.sent, res.rejected, res.abandoned, res.dropped, res.pending, res.buffered], [0, 1, 0, 1, 2, 1]);
    assert.deepEqual(r.client.stats().droppedCalls, { invalid_name: 1, too_large: 1 });
    assertConserved(r);
    r.transport.onAttempt = undefined;
    const next = await r.client.flush();
    assert.deepEqual(counts(next), [3, 0, 0, 0]);
    assertConserved(r);
  });
});

// ---- stats() read from inside the host's logger ---------------------------------------------------

/** Every call counted once: sent, rejected, abandoned, dropped (any time), pending or buffered. */
function everyCall(s: Stats): number {
  const drops = Object.values(s.droppedCalls).reduce<number>((a, b) => a + b, 0);
  return s.sentCalls + s.rejectedCalls + s.abandonedCalls + drops + s.pendingCalls + s.bufferedCalls;
}

interface Watched {
  client: Shahin;
  /** Makes one call and counts it as made. */
  call: (fn: (c: Shahin) => CallResult) => CallResult;
  /** Codes of every line the logger received, in order. */
  codes: string[];
  /** Lines at which stats() did not account for every call made so far. */
  broken: string[];
}

/**
 * A client whose logger reads `stats()` at every line and checks that it counts
 * every call made so far. Failures are recorded, not thrown: the SDK swallows
 * what a logger throws. A fresh client per scenario keeps each line's code out
 * of the other lines' throttle window.
 */
function watched(script: ScriptedResponse[], options: Record<string, unknown> = {}): Watched {
  const codes: string[] = [];
  const broken: string[] = [];
  let made = 0;
  // Set once the client exists; a line logged during construction is only recorded.
  const ref: { client?: Shahin } = {};
  const check = (_msg: string, fields?: Record<string, unknown>): void => {
    const code = String(fields?.['code']);
    codes.push(code);
    if (ref.client === undefined) return;
    const s = ref.client.stats();
    if (everyCall(s) !== made) broken.push(`${code}: ${String(everyCall(s))} counted of ${String(made)} made ${inspect(s)}`);
  };
  const transport = new RecordingTransport(script);
  const c = createClient(
    { ...base, logger: { warn: check, error: check }, maxInFlight: 1, ...options },
    { transport: transport.send, autoFlush: false, jitter: () => 0, sleep: () => Promise.resolve() },
  );
  ref.client = c;
  return {
    client: c,
    call: (fn) => {
      made++;
      return fn(c);
    },
    codes,
    broken,
  };
}

describe('stats() inside a warning counts every call made so far', () => {
  test('too_large, request_rejected and request_pending', async () => {
    const w = watched([{ status: 400 }, fail503], { retryMaxAttempts: 1, maxRequestBytes: 700 });
    w.call((c) => c.track('a_b', {}, { deviceId: 'rejected' }));
    w.call((c) => c.track('a_b', { big: 'x'.repeat(600) }, { deviceId: 'too-big' }));
    w.call((c) => c.track('a_b', {}, { deviceId: 'pending' }));
    w.call((c) => c.identify('u-1'));
    await w.client.flush();
    assert.deepEqual(w.codes, ['too_large', 'request_rejected', 'request_pending']);
    assert.deepEqual(w.broken, []);
  });

  test('request_abandoned', async () => {
    const w = watched(Array.from({ length: LIFETIME_ATTEMPTS }, () => fail503), { retryMaxAttempts: LIFETIME_ATTEMPTS });
    w.call((c) => c.track('a_b', {}, { deviceId: 'd1' }));
    w.call((c) => c.track('a_b', {}, { deviceId: 'd2' }));
    await w.client.flush();
    assert.deepEqual(w.codes, ['request_abandoned']);
    assert.deepEqual(w.broken, []);
  });

  test('buffer_full and the other call-time drops', () => {
    const w = watched([], { maxBufferedCalls: 1 });
    w.call((c) => c.track('a_b'));
    w.call((c) => c.track('a_b'));
    w.call((c) => c.track('Bad Name'));
    assert.deepEqual(w.codes, ['buffer_full', 'invalid_name']);
    assert.deepEqual(w.broken, []);
  });

  test('reserved_props_dropped and props_coerced are logged once the call is buffered', () => {
    const reserved = watched([]);
    reserved.call((c) => c.track('a_b', { shahin_x: 1, a: 1 }));
    const keys = watched([]);
    keys.call((c) => c.track('a_b', { m: new Map([[1, 2]]) }));
    const top = watched([]);
    top.call((c) => c.track('a_b', [1, 2]));
    assert.deepEqual([...reserved.codes, ...keys.codes, ...top.codes], ['reserved_props_dropped', 'props_coerced', 'props_coerced']);
    assert.deepEqual([...reserved.broken, ...keys.broken, ...top.broken], []);
  });

  test('a call dropped as buffer_full logs its drop alone, not that it went on', () => {
    const lines: string[] = [];
    const client = createClient(
      { ...base, maxBufferedCalls: 1, logger: { warn: (m, f) => lines.push(`${String(f?.['code'])}|${m}`), error: () => undefined } },
      { transport: new RecordingTransport().send, autoFlush: false },
    );
    client.track('a_b');
    const r = client.track('a_b', { shahin_x: 1, m: new Map() });
    assert.equal(r.accepted, false);
    assert.deepEqual(lines.map((l) => l.split('|')[0]), ['buffer_full']);
  });

  test('disabled: the props warnings say nothing is sent, never that the call went on', () => {
    const lines: string[] = [];
    const client = createClient({ ...base, disabled: true, logger: { warn: (m) => lines.push(m), error: () => undefined } }, {});
    assert.equal(client.track('a_b', { shahin_x: 1 }).accepted, true);
    assert.equal(client.track('b_c', [1]).accepted, true);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.doesNotMatch(line, /went on/);
      assert.match(line, /disabled/);
    }
  });

  test('a build that throws counts its calls rejected before the error line', async () => {
    const ref: { d?: Delivery } = {};
    const seen: number[] = [];
    const log: Logger = {
      warn: () => undefined,
      error: () => {
        if (ref.d !== undefined) seen.push(everyCall(ref.d.stats()));
      },
    };
    const d = delivery(new RecordingTransport().send, {
      log,
      build: () => {
        throw new Error('build');
      },
    });
    ref.d = d;
    d.push(trackCall(1));
    d.push(trackCall(2));
    const out = await d.flush();
    assert.equal(out.rejected, 1);
    assert.deepEqual(seen, [2]);
  });
});

// ---- onFlush ----------------------------------------------------------------------------------

describe('onFlush', () => {
  test('a throwing onFlush is logged, and the next flush still works and still reports', async () => {
    let calls = 0;
    const r = rig([], {
      onFlush: () => {
        calls++;
        throw new Error('hook');
      },
    });
    r.track('a_b');
    assert.equal((await r.client.flush()).sent, 1);
    r.track('a_b');
    assert.equal((await r.client.flush()).sent, 1);
    assert.equal(calls, 2);
    assert.equal(r.lines.filter((l) => l.msg === 'a callback threw').length, 1, 'the second line falls in the throttle window');
    assertConserved(r);
  });

  test('an async onFlush that rejects is logged, never an unhandled rejection', async () => {
    const r = rig([], { onFlush: () => Promise.reject(new Error('async hook')) });
    r.track('a_b');
    await r.client.flush();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(r.lines.some((l) => l.msg === 'a callback threw' && l.fields?.['error'] === 'async hook'));
    assertConserved(r);
  });

  test('an onFlush that calls flush() does not deadlock: its flush queues behind and resolves', async () => {
    const seen: FlushResult[] = [];
    let inner: Promise<FlushResult> | undefined;
    const late: { r?: Rig } = {};
    const r = rig([], {
      onFlush: (res: FlushResult) => {
        seen.push(res);
        if (inner === undefined && late.r !== undefined) {
          late.r.track('a_b', { deviceId: 'from-hook' });
          inner = late.r.client.flush();
        }
      },
    });
    late.r = r;
    r.track('a_b');
    const outer = await r.client.flush();
    assert.ok(inner);
    const nested = await inner;
    assert.deepEqual([outer.sent, nested.sent], [1, 1]);
    assert.deepEqual(seen, [outer, nested]);
    assertConserved(r);
  });

  test('the result is frozen deeply; a hook that mutates it throws inside the hook, and the caller sees the truth', async () => {
    const tries: string[] = [];
    let handed: FlushResult | undefined;
    const attempt = (what: string, mutate: () => void): void => {
      try {
        mutate();
        tries.push(`${what}: changed`);
      } catch {
        tries.push(`${what}: refused`);
      }
    };
    const r = rig([{ status: 400, body: 'no' }], {
      onFlush: (res: FlushResult) => {
        handed = res;
        // The public type is readonly; a plain-JS host can still try to write, so test through a writable view.
        const w = res as unknown as { sent: number; pending: number; failures: { status?: number }[] };
        attempt('sent', () => {
          w.sent = 99;
        });
        attempt('failures.push', () => {
          w.failures.push({ status: 1 });
        });
        attempt('failure entry', () => {
          const f = w.failures[0];
          if (f !== undefined) f.status = 200;
        });
        w.pending = 7; // uncaught: safeCall must catch it, the engine never sees it
      },
    });
    r.track('a_b', { deviceId: 'd1' });
    r.track('a_b', { deviceId: 'd2' });
    const res = await r.client.flush();
    assert.equal(handed, res, 'the hook and the caller share one frozen object');
    assert.deepEqual(tries, ['sent: refused', 'failures.push: refused', 'failure entry: refused']);
    assert.ok(Object.isFrozen(res) && Object.isFrozen(res.failures) && res.failures.every((f) => Object.isFrozen(f)));
    assert.deepEqual(res, {
      sent: 1,
      rejected: 1,
      abandoned: 0,
      dropped: 0,
      pending: 0,
      buffered: 0,
      failures: [{ mode: 'e_named', status: 400, class: 'rejected', attempts: 1, calls: 1, snippet: 'no' }],
    });
    assert.ok(r.lines.some((l) => l.msg === 'a callback threw' && String(l.fields?.['error']).includes('read only')));
    r.track('a_b');
    assert.equal((await r.client.flush()).sent, 1, 'the next flush still works');
    assertConserved(r);
  });

  test('onFlush runs for every flush, an empty one too', async () => {
    const seen: FlushResult[] = [];
    const r = rig([], { onFlush: (res: FlushResult) => seen.push(res) });
    await r.client.flush();
    assert.equal(seen.length, 1);
    assertConserved(r);
  });
});

// ---- flushes never overlap ------------------------------------------------------------------

test('a flush issued while one runs stays pending until the calls before it reach an outcome', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const modes: string[] = [];
  let first = true;
  const transport: Transport = async (req) => {
    modes.push(req.mode);
    if (first) {
      first = false;
      await gate;
    }
    return { kind: 'success', status: 200 };
  };
  const client = createClient(
    { ...base, logger: { warn: () => undefined, error: () => undefined } },
    { transport, jitter: () => 0, sleep: () => Promise.resolve(), autoFlush: false },
  );
  client.track('a_b');
  const f1 = client.flush();
  await new Promise<void>((resolve) => setImmediate(resolve)); // request 1 is now in flight
  client.identify('u');
  let f2Done = false;
  const f2 = client.flush().then((res) => {
    f2Done = true;
    return res;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f2Done, false, 'the second flush must not resolve while the first runs');
  assert.deepEqual(modes, ['e_named'], 'nothing overlaps the attempt in flight');
  release();
  const [a, b] = await Promise.all([f1, f2]);
  assert.deepEqual([a.sent, b.sent], [1, 1]);
  assert.deepEqual(modes, ['e_named', 'identify_api']);
});

// ---- logging ----------------------------------------------------------------------------

test('one line per failed request, keyed by code, status class and mode', async () => {
  const r = rig([{ status: 401 }, { status: 302 }, { status: 403 }, { status: 500 }], { retryMaxAttempts: 1 });
  for (let i = 0; i < 4; i++) r.track('a_b', { deviceId: `d${String(i)}` });
  r.note(r.client.identify('u'));
  const res = await r.client.flush();
  assert.deepEqual(counts(res), [0, 3, 0, 2]);
  const keys = r.lines.map((l) => [l.fields?.['code'], l.fields?.['statusClass'], l.fields?.['mode'], l.fields?.['status']]);
  // The 403 shares request_rejected:4xx:e_named with the 401 inside the window, so it is suppressed.
  assert.deepEqual(keys, [
    ['request_rejected', '4xx', 'e_named', 401],
    ['request_rejected', '3xx', 'e_named', 302],
    ['request_pending', '5xx', 'e_named', undefined],
  ]);
  assert.ok(!JSON.stringify(r.lines).includes(base.privateKey));
  assertConserved(r);
});

test('a broken transport and a failed build are logged under distinct codes', async () => {
  const lines: string[] = [];
  const logger: Logger = { warn: () => undefined, error: (_m, f) => lines.push(String(f?.['code'])) };
  const broken = createClient(
    { ...base, logger },
    { transport: (() => Promise.resolve(undefined)) as unknown as Transport, autoFlush: false, sleep: () => Promise.resolve() },
  );
  broken.track('a_b');
  const out = await broken.flush();
  assert.deepEqual([out.rejected, out.pending], [1, 0], 'a broken transport is never retried');
  assert.deepEqual(out.failures, [{ mode: 'e_named', class: 'rejected', attempts: 1, calls: 1, snippet: 'transport error' }]);
  let armed = false;
  // Throws once: the logger's throttle reads the same clock right after.
  const clock = (): number => {
    if (armed) {
      armed = false;
      throw new Error('clock');
    }
    return NOW;
  };
  const failing = createClient({ ...base, logger }, { clock, transport: new RecordingTransport().send, autoFlush: false });
  failing.track('a_b');
  armed = true;
  const built = await failing.flush();
  assert.equal(built.rejected, 1);
  assert.deepEqual(lines, ['transport_contract_violation', 'request_build_failed']);
});

// ---- backoff and Retry-After ------------------------------------------------------------------

describe('backoff and Retry-After', () => {
  test('full-jitter backoff: before retry n, jitter × min(retryMaxDelay, retryBaseDelay × 2^(n−1))', async () => {
    const r = rig(Array.from({ length: 5 }, () => fail503), { retryMaxAttempts: 6, retryBaseDelay: 100, retryMaxDelay: 1000 }, () => 1);
    r.track('a_b');
    assert.equal((await r.client.flush()).sent, 1);
    assert.deepEqual(r.waits, [100, 200, 400, 800, 1000]);
    assertConserved(r);
    const half = rig([fail503, fail503], { retryMaxAttempts: 3, retryBaseDelay: 101, retryMaxDelay: 1000 }, () => 0.5);
    half.track('a_b');
    await half.client.flush();
    assert.deepEqual(half.waits, [50, 101]);
    assertConserved(half);
  });

  test('no backoff state carries across flushes: a pending request is attempted at once', async () => {
    const r = rig([fail503, fail503], { retryMaxAttempts: 2, retryBaseDelay: 100, retryMaxDelay: 1000 }, () => 1);
    r.track('a_b');
    assert.equal((await r.client.flush()).pending, 1);
    assert.deepEqual(r.waits, [100]);
    assert.equal((await r.client.flush()).sent, 1);
    assert.deepEqual(r.waits, [100], 'the next flush waited nothing before its first attempt');
    assertConserved(r);
  });

  test('within a flush, Retry-After replaces the backoff and is capped at retryMaxDelay', async () => {
    const r = rig(
      [{ status: 429, headers: { 'retry-after': '86400' } }, { status: 503, headers: { 'retry-after': '1' } }, fail503],
      { retryMaxAttempts: 4, retryBaseDelay: 100, retryMaxDelay: 3000 },
      () => 1,
    );
    r.track('a_b');
    assert.equal((await r.client.flush()).sent, 1);
    // 86400 s capped to 3000; then 1 s (not 1 s + backoff); then plain backoff for retry 3: 100 × 2^2.
    assert.deepEqual(r.waits, [3000, 1000, 400]);
    assertConserved(r);
  });

  test('Retry-After on another status is ignored; an unparseable one changes nothing', async () => {
    const r = rig(
      [{ status: 500, headers: { 'retry-after': '9' } }, { status: 503, headers: { 'retry-after': 'soon' } }],
      { retryMaxAttempts: 3, retryBaseDelay: 100, retryMaxDelay: 3000 },
      () => 1,
    );
    r.track('a_b');
    await r.client.flush();
    assert.deepEqual(r.waits, [100, 200]);
    assertConserved(r);
  });

  test('across flushes the next flush waits for the deadline, never more than the cap after the response', async () => {
    const r = rig([{ status: 503, headers: { 'retry-after': '86400' } }], { retryMaxAttempts: 1, retryMaxDelay: 3000 }, () => 1);
    r.track('a_b');
    assert.equal((await r.client.flush()).pending, 1);
    assert.deepEqual(r.waits, []);
    r.clock.advance(1000);
    const res = await r.client.flush();
    assert.deepEqual([res.sent, r.waits], [1, [2000]], 'waited the rest of the capped 3000, then sent');
    assertConserved(r);
  });

  test('a deadline already past is not waited for, and a clock that stepped back waits at most the cap', async () => {
    const past = rig([{ status: 429, headers: { 'retry-after': '2' } }], { retryMaxAttempts: 1, retryMaxDelay: 3000 });
    past.track('a_b');
    await past.client.flush();
    past.clock.advance(5000);
    await past.client.flush();
    assert.deepEqual(past.waits, []);
    assertConserved(past);
    const back = rig([{ status: 429, headers: { 'retry-after': '2' } }], { retryMaxAttempts: 1, retryMaxDelay: 3000 });
    back.track('a_b');
    await back.client.flush();
    back.clock.advance(-60_000);
    await back.client.flush();
    assert.deepEqual(back.waits, [3000]);
    assertConserved(back);
  });

  test('a cap of 0 never waits for the header', async () => {
    const r = rig([{ status: 429, headers: { 'retry-after': '60' } }], { retryMaxAttempts: 2, retryBaseDelay: 0, retryMaxDelay: 0 }, () => 1);
    r.track('a_b');
    assert.equal((await r.client.flush()).sent, 1);
    assert.deepEqual(r.waits, []);
    assertConserved(r);
  });
});

// ---- the host's deadline (Delivery signal) -----------------------------------------------------

function trackCall(sq: number): TrackCall {
  return { kind: 'track', n: 'a_b', prJson: '{}', id: `id-${String(sq)}`, sq, ts: NOW, env: { deviceId: `d${String(sq)}` } };
}

function delivery(transport: Transport, over: Partial<DeliveryOptions> = {}): Delivery {
  return new Delivery({
    maxInFlight: 1,
    retryMaxAttempts: 1,
    retryBaseDelay: 0,
    retryMaxDelay: 0,
    transport,
    clock: () => NOW,
    jitter: () => 0,
    sleep: () => Promise.resolve(),
    log: { warn: () => undefined, error: () => undefined },
    build: (calls, nowMs) =>
      buildRequests(calls, {
        collectorUrl: new URL(base.collectorUrl),
        apiKey: base.apiKey,
        signingKey: base.privateKey,
        nowMs,
        maxRequestBytes: 2_097_152,
      }),
    onFlush: undefined,
    ...over,
  });
}

describe('the host deadline', () => {
  test('an attempt cut short by the host does not count toward the lifetime budget', async () => {
    const ac = new AbortController();
    let attempts = 0;
    const transport: Transport = (_req, signal) => {
      attempts++;
      if (attempts === 1) {
        ac.abort();
        assert.equal(signal.aborted, true, 'the transport sees the host signal');
        return Promise.resolve({ kind: 'retryable', cause: 'network', snippet: '' });
      }
      return Promise.resolve({ kind: 'retryable', status: 503, cause: 'status', snippet: '' });
    };
    const d = delivery(transport, { retryMaxAttempts: LIFETIME_ATTEMPTS });
    d.push(trackCall(1));
    const cut = await d.flush(ac.signal);
    assert.deepEqual(counts(cut), [0, 0, 0, 1]);
    // Had the cut attempt counted, the 9th failure of the next flush would abandon the request.
    const next = await d.flush();
    assert.deepEqual(counts(next), [0, 0, 1, 0]);
    assert.equal(next.failures[0]?.attempts, LIFETIME_ATTEMPTS);
    assert.equal(attempts, 1 + LIFETIME_ATTEMPTS, 'the cut attempt plus 10 counted ones');
    assert.equal(d.stats().retries, LIFETIME_ATTEMPTS - 1);
  });

  test('an aborted retry is not counted in retries, and the retry that completes is counted once', async () => {
    const ac = new AbortController();
    const outcomes: (() => AttemptOutcome)[] = [
      () => ({ kind: 'retryable', status: 503, cause: 'status', snippet: '' }),
      () => {
        ac.abort();
        return { kind: 'retryable', cause: 'network', snippet: '' };
      },
    ];
    const d = delivery(() => Promise.resolve((outcomes.shift() ?? (() => ({ kind: 'success', status: 200 }) as const))()), {
      retryMaxAttempts: 3,
    });
    d.push(trackCall(1));
    assert.deepEqual(counts(await d.flush(ac.signal)), [0, 0, 0, 1]);
    assert.equal(d.stats().retries, 0, 'the first attempt is no retry; the aborted one counts nowhere');
    assert.deepEqual(counts(await d.flush()), [1, 0, 0, 0]);
    assert.equal(d.stats().retries, 1);
  });

  test('an answer that arrives as the host aborts still decides: a 2xx is sent', async () => {
    const ac = new AbortController();
    const d = delivery(() => {
      ac.abort();
      return Promise.resolve({ kind: 'success', status: 200 });
    });
    d.push(trackCall(1));
    d.push(trackCall(2));
    const res = await d.flush(ac.signal);
    assert.deepEqual(counts(res), [1, 0, 0, 1], 'sent, then nothing more once aborted');
  });

  test('a flush whose signal is already aborted sends nothing and keeps the calls buffered', async () => {
    let attempts = 0;
    const d = delivery(() => {
      attempts++;
      return Promise.resolve({ kind: 'success', status: 200 });
    });
    d.push(trackCall(1));
    const ac = new AbortController();
    ac.abort();
    const res = await d.flush(ac.signal);
    assert.deepEqual([res.buffered, res.pending, attempts], [1, 0, 0]);
    assert.equal((await d.flush()).sent, 1);
  });

  test('a flush queued behind a running one resolves at its own abort, reported once; its late turn does nothing', async () => {
    let release: (o: AttemptOutcome) => void = () => undefined;
    let attempts = 0;
    const reported: FlushResult[] = [];
    const idle: boolean[] = [];
    const d = delivery(
      () => {
        attempts++;
        return new Promise<AttemptOutcome>((ok) => {
          release = ok;
        });
      },
      { onFlush: (f) => reported.push(f), afterRun: (i) => idle.push(i) },
    );
    d.push(trackCall(1));
    const running = d.flush();
    await new Promise<void>((ok) => setImmediate(ok));
    d.push(trackCall(2));
    const ac = new AbortController();
    const queued = d.flush(ac.signal);
    ac.abort();
    const early = await queued;
    assert.deepEqual([early.sent, early.pending, early.buffered], [0, 1, 1], 'a fresh result: what is undelivered now');
    assert.ok(Object.isFrozen(early));
    assert.deepEqual(reported, [early]);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    release({ kind: 'success', status: 200 });
    assert.equal((await running).sent, 1);
    await new Promise<void>((ok) => setImmediate(ok));
    assert.equal(attempts, 1, 'the aborted flush never built or sent call 2');
    assert.equal(reported.length, 2, 'the late turn reports nothing');
    assert.deepEqual(idle, [false, true], 'afterRun after each run; idle once the last ends');
    assert.equal(d.bufferedCount(), 1);
  });

  test('a transport that ignores the abort cannot hold the flush: pending at once, and the attempt counts nowhere', async () => {
    const ac = new AbortController();
    let attempts = 0;
    const d = delivery(() => {
      attempts++;
      return attempts === 1 ? new Promise<AttemptOutcome>(() => undefined) : Promise.resolve({ kind: 'success', status: 200 });
    });
    d.push(trackCall(1));
    const flushing = d.flush(ac.signal);
    await new Promise<void>((ok) => setImmediate(ok));
    ac.abort();
    assert.deepEqual(counts(await flushing), [0, 0, 0, 1]);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    assert.deepEqual(counts(await d.flush()), [1, 0, 0, 0]);
    assert.equal(d.stats().retries, 0, 'the ignored-abort attempt was not counted');
  });

  test('an abort during a wait stops the flush before the next attempt', async () => {
    const ac = new AbortController();
    let attempts = 0;
    const d = delivery(
      () => {
        attempts++;
        return Promise.resolve({ kind: 'retryable', status: 503, cause: 'status', snippet: '' });
      },
      {
        retryMaxAttempts: 3,
        retryBaseDelay: 10,
        retryMaxDelay: 10,
        jitter: () => 1,
        sleep: () => {
          ac.abort();
          return Promise.resolve();
        },
      },
    );
    d.push(trackCall(1));
    const res = await d.flush(ac.signal);
    assert.deepEqual([res.pending, attempts], [1, 1]);
  });
});

test('defaultSleep resolves at once on an aborted signal and on abort, leaving no listener behind', async () => {
  const done = new AbortController();
  done.abort();
  await defaultSleep(60_000, done.signal);
  const ac = new AbortController();
  const waiting = defaultSleep(60_000, ac.signal);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 1);
  ac.abort();
  await waiting;
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  // The timer is ref'd, so it alone holds the event loop. Unref'd, Node 18's runner
  // saw the loop end here and cancelled the test mid-await.
  await defaultSleep(0);
});

/**
 * End to end in a child process that holds nothing else: `track(); await
 * flush()` against a collector answering 503, 503, then 200. Real waits (jitter 1:
 * 20 ms, then 40 ms) on the default ref'd sleep keep the child alive until the
 * event is delivered; it then exits normally (keep-alive sockets are unref'd).
 */
test('a process awaiting flush() stays alive through the retry waits, delivers, then exits', async () => {
  const answers = [503, 503];
  let attempts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      attempts++;
      res.writeHead(answers.shift() ?? 200);
      res.end('1');
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    const script = `
      const { createClient } = require(${JSON.stringify(join(__dirname, '..', 'src', 'client.js'))});
      const quiet = { warn: () => undefined, error: () => undefined };
      const client = createClient(
        { collectorUrl: 'http://127.0.0.1:${String(port)}/', apiKey: '000000000000', privateKey: 'k',
          logger: quiet, retryBaseDelay: 20, retryMaxDelay: 40 },
        { jitter: () => 1, autoFlush: false },
      );
      client.track('a_b');
      client.flush().then((r) => { process.stdout.write(JSON.stringify(r)); });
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
    assert.equal(attempts, 3, 'the child lived through both waits');
    const res = JSON.parse(out) as FlushResult;
    assert.deepEqual([res.sent, res.pending, res.rejected], [1, 0, 0]);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

// ---- order never inverts ------------------------------------------------------------------------

const outcomeArb = fc.constantFrom<ScriptedResponse>(
  { status: 200 },
  { status: 503 },
  { status: 429, headers: { 'retry-after': '1' } },
  { status: 400 },
  { error: 'network' },
  { error: 'timeout' },
);

type Step = { kind: 'track' } | { kind: 'flush' } | { kind: 'settle' };

const stepArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Step>({ kind: 'track' }) },
  { weight: 2, arbitrary: fc.constant<Step>({ kind: 'flush' }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: 'settle' }) },
);

test('order never inverts: no later request is attempted while an earlier one is pending (property)', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(outcomeArb, { maxLength: 40 }),
      fc.array(stepArb, { maxLength: 30 }),
      fc.integer({ min: 1, max: 4 }),
      async (script, steps, retryMaxAttempts) => {
        const r = rig(script, { retryMaxAttempts, retryMaxDelay: 5000 });
        const issued: Promise<FlushResult>[] = [];
        let n = 0;
        for (const step of steps) {
          if (step.kind === 'track') r.track('a_b', { deviceId: `d${String(++n)}` });
          else if (step.kind === 'flush') issued.push(r.client.flush());
          else await Promise.all(issued);
        }
        await Promise.all(issued);
        // Drain: the script has run out (or will), so everything still pending goes out now.
        // Each flush spends at least one scripted failure or empties the queue, so this ends.
        for (let i = 0; i < 100 && r.client.stats().pendingRequests + r.client.stats().bufferedCalls > 0; i++) {
          await r.client.flush();
        }
        const seq = attemptedSq(r.transport);
        for (let i = 1; i < seq.length; i++) {
          assert.ok((seq[i] ?? 0) >= (seq[i - 1] ?? 0), `attempt order inverted: ${seq.join(',')}`);
        }
        assertConserved(r);
        assert.equal(r.client.stats().pendingRequests, 0);
      },
    ),
    { numRuns: 200 },
  );
});

// Keep the AttemptOutcome import honest: a retryable outcome without a status still classifies.
test('a retryable outcome with no status reports its cause as the status class', async () => {
  const outcomes: AttemptOutcome[] = [{ kind: 'retryable', cause: 'timeout', snippet: '' }];
  const lines: LogLine[] = [];
  const client = createClient(
    { ...base, retryMaxAttempts: 1, logger: { warn: (msg, fields) => lines.push({ level: 'warn', msg, fields }), error: () => undefined } },
    { transport: () => Promise.resolve(outcomes.shift() ?? { kind: 'success', status: 200 }), autoFlush: false, sleep: () => Promise.resolve() },
  );
  client.track('a_b');
  assert.equal((await client.flush()).pending, 1);
  assert.deepEqual([lines[0]?.fields?.['code'], lines[0]?.fields?.['statusClass']], ['request_pending', 'timeout']);
});

// ---- concurrent delivery (maxInFlight ≥ 2) ------------------------------------------------------

const OK_200: AttemptOutcome = { kind: 'success', status: 200 };
const DOWN_503: AttemptOutcome = { kind: 'retryable', status: 503, cause: 'status', snippet: '' };
const BAD_400: AttemptOutcome = { kind: 'rejected', status: 400, snippet: '' };
const tooMany = (retryAfterMs: number): AttemptOutcome => ({ kind: 'retryable', status: 429, cause: 'status', snippet: '', retryAfterMs });

/**
 * A client whose network and waits are held by the test: an attempt stays in flight until
 * `net.answer(k)`, a wait until `waits.endEarliest()`, close's deadline until `timers.advance`.
 * Every `send(user)` is its own request (a fresh `clientIp` per call), keyed by `user`.
 */
function heldRig(options: Record<string, unknown>) {
  const clock = fakeClock(NOW);
  const net = new HeldTransport();
  const waits = heldSleep(clock);
  const timers = fakeTimers(clock);
  let accepted = 0;
  let ip = 0;
  const client = createClient(
    { ...base, logger: { warn: () => undefined, error: () => undefined }, ...options },
    {
      clock: clock.now,
      random: (n) => new Uint8Array(n).fill(0x44),
      transport: net.send,
      jitter: () => 0,
      sleep: waits.sleep,
      setTimer: timers.set,
      autoFlush: false,
    },
  );
  const userOf = (k: number): string => String((net.requests[k]?.body as { u?: string } | undefined)?.u);
  return {
    client,
    clock,
    net,
    waits,
    timers,
    send: (user: string): void => {
      ip++;
      if (client.track('a_b', {}, { userId: user, clientIp: `198.51.100.${String(ip)}` }).accepted) accepted++;
    },
    userOf,
    /** The user of every attempt, in start order. */
    attempted: (): string[] => net.requests.map((_, k) => userOf(k)),
    inFlight: (): string[] => net.inFlight.map((a) => userOf(a.k)),
    /** Answers the attempt of `user` in flight. */
    answer: (user: string, outcome: AttemptOutcome = OK_200): void => {
      const a = net.inFlight.find((x) => userOf(x.k) === user);
      assert.ok(a !== undefined, `${user} is in flight (in flight: ${net.inFlight.map((x) => userOf(x.k)).join(',')})`);
      net.answer(a.k, outcome);
    },
    conserved: (): void => {
      const st = client.stats();
      assert.equal(st.sentCalls + st.rejectedCalls + st.abandonedCalls + st.pendingCalls + st.bufferedCalls, accepted, inspect(st));
    },
  };
}

/** Settles a promise into a flag the test can read without awaiting it. */
function watchFlush(p: Promise<FlushResult>): { done: () => boolean; result: Promise<FlushResult> } {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => undefined,
  );
  return { done: () => done, result: p };
}

describe('concurrent delivery', () => {
  test('never more than maxInFlight requests are in progress, and a freed place is filled at once', async () => {
    const r = heldRig({ maxInFlight: 3 });
    for (let i = 0; i < 10; i++) r.send(`user-${String(i)}`);
    const f = r.client.flush();
    await quiet();
    assert.deepEqual(r.inFlight(), ['user-0', 'user-1', 'user-2']);
    while (r.net.inFlight.length > 0) {
      const before = r.net.requests.length;
      const oldest = r.net.inFlight[0];
      assert.ok(oldest !== undefined);
      r.net.answer(oldest.k);
      await quiet();
      assert.ok(r.net.inFlight.length <= 3);
      if (before < 10) assert.equal(r.net.requests.length, before + 1, 'the freed place took the next request');
    }
    assert.deepEqual(counts(await f), [10, 0, 0, 0]);
    assert.equal(r.net.maxInFlight, 3);
    assert.deepEqual(r.attempted(), Array.from({ length: 10 }, (_, i) => `user-${String(i)}`), 'first attempts start in call order');
    r.conserved();
  });

  test('requests of one user go one at a time, in call order, while another user proceeds', async () => {
    const r = heldRig({ maxInFlight: 4 });
    for (const u of ['a', 'b', 'a', 'b', 'a']) r.send(u);
    const f = r.client.flush();
    await quiet();
    assert.deepEqual(r.inFlight(), ['a', 'b'], 'the second a and b wait for their first');
    r.answer('b');
    await quiet();
    assert.deepEqual(r.inFlight(), ['a', 'b'], 'b2 started when b1 was answered; a2 still waits');
    r.answer('b');
    await quiet();
    assert.deepEqual(r.inFlight(), ['a']);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(r.inFlight(), ['a'], 'one a at a time');
      r.answer('a');
      await quiet();
    }
    assert.deepEqual(counts(await f), [5, 0, 0, 0]);
    assert.deepEqual(r.attempted(), ['a', 'b', 'b', 'a', 'a']);
    const ips = r.net.requests.filter((_, k) => r.userOf(k) === 'a').map((q) => (q.body as { ar: { c_ip: string } }).ar.c_ip);
    assert.deepEqual(ips, ['198.51.100.1', '198.51.100.3', '198.51.100.5'], "a's requests in call order");
    r.conserved();
  });

  test('a pending request holds the later requests of its key, and only those, into the next flush', async () => {
    const r = heldRig({ maxInFlight: 2, retryMaxAttempts: 1 });
    for (const u of ['a', 'b', 'a']) r.send(u);
    const f1 = r.client.flush();
    await quiet();
    r.answer('a', DOWN_503);
    r.answer('b');
    await quiet();
    assert.deepEqual(r.inFlight(), [], 'a2 is never attempted behind the pending a1');
    assert.deepEqual(counts(await f1), [1, 0, 0, 2]);
    assert.equal(r.client.stats().pendingRequests, 2);
    const f2 = r.client.flush();
    await quiet();
    assert.deepEqual(r.inFlight(), ['a'], 'the next flush starts with the pending a1, and a2 still waits for it');
    r.answer('a');
    await quiet();
    r.answer('a');
    assert.deepEqual(counts(await f2), [2, 0, 0, 0]);
    assert.deepEqual(r.attempted(), ['a', 'b', 'a', 'a']);
    r.conserved();
  });

  test('a Retry-After deadline holds every start, whatever the key; the retry keeps its place; the hold is waited for once', async () => {
    const r = heldRig({ maxInFlight: 2, retryMaxAttempts: 2 });
    for (const u of ['a', 'b', 'c']) r.send(u);
    const f = r.client.flush();
    await quiet();
    r.answer('a', tooMany(2000));
    await quiet();
    assert.deepEqual(r.inFlight(), ['b'], "a's retry keeps its place, so c has none");
    assert.equal(r.waits.waits.length, 1, 'a may retry but for the hold: one wait');
    r.answer('b');
    await quiet();
    assert.deepEqual(r.inFlight(), [], 'c has a place now, but the hold stops it too');
    assert.deepEqual(r.waits.waits.map((w) => w.ms), [2000], 'still the one wait');
    r.waits.endEarliest();
    await quiet();
    assert.deepEqual(r.inFlight(), ['a', 'c'], "after the hold: a's retry, then c, in queue order");
    r.answer('a');
    r.answer('c');
    assert.deepEqual(counts(await f), [3, 0, 0, 0]);
    assert.equal(r.clock.now(), NOW + 2000);
    assert.equal(r.client.stats().retries, 1);
    r.conserved();
  });

  test('a backoff wait keeps its place but holds no other key', async () => {
    const clock = fakeClock(NOW);
    const net = new HeldTransport();
    const waits = heldSleep(clock);
    const client = createClient(
      { ...base, maxInFlight: 2, retryMaxAttempts: 2, retryBaseDelay: 100, retryMaxDelay: 1000, logger: { warn: () => undefined, error: () => undefined } },
      { clock: clock.now, random: (n) => new Uint8Array(n).fill(0x45), transport: net.send, jitter: () => 1, sleep: waits.sleep, autoFlush: false },
    );
    for (const u of ['a', 'b', 'c']) client.track('a_b', {}, { userId: u });
    const f = client.flush();
    await quiet();
    net.answer(0, DOWN_503);
    await quiet();
    assert.deepEqual(waits.waits.map((w) => w.ms), [100], 'a waits its backoff');
    assert.deepEqual(net.inFlight.map((x) => x.k), [1], 'and keeps its place: c has not started');
    net.answer(1);
    await quiet();
    assert.equal(net.requests.length, 3, 'b answered: c takes its place while a still backs off');
    waits.endEarliest();
    await quiet();
    assert.equal(net.requests.length, 4, "a's retry");
    for (const a of [...net.inFlight]) net.answer(a.k);
    assert.deepEqual(counts(await f), [3, 0, 0, 0]);
  });

  test('flush resolves only once every attempt in flight has its answer', async () => {
    const r = heldRig({ maxInFlight: 4 });
    for (const u of ['a', 'b', 'c']) r.send(u);
    const f = watchFlush(r.client.flush());
    await quiet();
    r.answer('c');
    r.answer('a');
    await quiet();
    assert.equal(f.done(), false, 'b is still in flight');
    r.answer('b');
    assert.deepEqual(counts(await f.result), [3, 0, 0, 0]);
  });

  test('close at its deadline cuts every attempt in flight: they stay pending, count nowhere, and the next close sends them', async () => {
    const r = heldRig({ maxInFlight: 4 });
    for (const u of ['a', 'b', 'c']) r.send(u);
    const closing = r.client.close({ timeoutMs: 50 });
    await quiet();
    assert.deepEqual(r.inFlight(), ['a', 'b', 'c']);
    r.timers.advance(50);
    const cut = await closing;
    assert.deepEqual(counts(cut), [0, 0, 0, 3]);
    assert.equal(r.net.inFlight.length, 0, 'no attempt is left in flight');
    assert.equal(r.client.stats().retries, 0);
    const again = r.client.close();
    await quiet();
    assert.deepEqual(r.inFlight(), ['a', 'b', 'c']);
    for (const u of ['a', 'b', 'c']) r.answer(u);
    assert.deepEqual(counts(await again), [3, 0, 0, 0]);
    assert.equal(r.client.stats().retries, 0, 'the cut attempts counted nowhere: each request was sent at its first counted attempt');
    r.conserved();
  });

  test('a deadline during a Retry-After hold ends the flush; the next flush waits out the rest of the hold before any start', async () => {
    const r = heldRig({ maxInFlight: 2, retryMaxAttempts: 2 });
    for (const u of ['a', 'b', 'c']) r.send(u);
    const f1 = r.client.flush({ timeoutMs: 1000 });
    await quiet();
    r.answer('a', tooMany(3000));
    await quiet();
    assert.equal(r.waits.waits.length, 1, 'the hold wait runs while b is still in flight');
    r.timers.advance(1000);
    assert.deepEqual(counts(await f1), [0, 0, 0, 3]);
    assert.deepEqual([r.net.inFlight.length, r.waits.waits.length], [0, 0], 'the cut ended the attempt and the wait');
    const f2 = r.client.flush();
    await quiet();
    assert.deepEqual(r.waits.waits.map((w) => w.ms), [2000], "a's deadline is still live: the rest of it");
    assert.deepEqual(r.inFlight(), []);
    r.waits.endEarliest();
    await quiet();
    assert.deepEqual(r.inFlight(), ['a', 'b']);
    r.answer('a');
    r.answer('b');
    await quiet();
    r.answer('c');
    assert.deepEqual(counts(await f2), [3, 0, 0, 0]);
    assert.equal(r.client.stats().retries, 1, "a's second counted attempt; b's cut attempt counted nowhere");
    r.conserved();
  });

  test('FlushResult and stats() count every outcome of requests settled out of order', async () => {
    const r = heldRig({ maxInFlight: 4, retryMaxAttempts: LIFETIME_ATTEMPTS });
    for (const u of ['ok-1', 'bad', 'down', 'broken', 'ok-2']) r.send(u);
    const f = r.client.flush();
    await quiet();
    const answers: Record<string, AttemptOutcome> = {
      bad: BAD_400,
      down: DOWN_503,
      broken: { kind: 'nonsense' } as unknown as AttemptOutcome,
    };
    // Newest first: each answer lands while older requests are still in flight.
    while (r.net.inFlight.length > 0) {
      const newest = r.net.inFlight[r.net.inFlight.length - 1];
      assert.ok(newest !== undefined);
      r.net.answer(newest.k, answers[r.userOf(newest.k)] ?? OK_200);
      await quiet();
    }
    const res = await f;
    assert.deepEqual(counts(res), [2, 2, 1, 0]);
    assert.deepEqual(res.failures.map((x) => [x.class, x.attempts]).sort(), [['abandoned', LIFETIME_ATTEMPTS], ['rejected', 1], ['rejected', 1]]);
    const st = r.client.stats();
    assert.deepEqual([st.sentCalls, st.rejectedCalls, st.abandonedCalls, st.pendingRequests, st.retries], [2, 2, 1, 0, LIFETIME_ATTEMPTS - 1]);
    assert.equal(r.net.maxInFlight, 4);
    r.conserved();
  });
});
