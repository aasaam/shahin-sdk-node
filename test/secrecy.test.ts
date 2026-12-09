import './support/trap';

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { inspect } from 'node:util';

import { createClient, Shahin } from '../src/client';
import { resolveConfig } from '../src/config';
import type { DropCode } from '../src/errors';
import type { Logger } from '../src/log';
import type { CallResult, FlushResult } from '../src/types';
import { fakeClock, fakeTimers, RecordingTransport } from './support/fakes';

// 62 characters with a border (first == last), so a redactor that mishandles a key
// that starts and ends alike (overlapping split points) would show.
const PRIVATE = 'Qk7mT2xW9vRz4NcB8yLh3JdF6sGa1UXo5iZt0VnMbCq8wEkHrYj2DuAf7SgPlQ';
const INGEST = 'Zr3pN8vKc5HxD1mWq9TbLy6JgFe2Uas4oIt7VnRhCw0EkMj8YdBu5SfQlPaGoZ';
const NOW = 1_790_000_000_000;
const API_KEY = 'abcdefghijkl';

assert.equal(PRIVATE.length, 62);
assert.equal(INGEST.length, 62);
assert.equal(PRIVATE[0], PRIVATE[61]);
assert.equal(INGEST[0], INGEST[61]);

const DROP_CODES: readonly DropCode[] = [
  'invalid_name', 'invalid_user_id', 'invalid_groups', 'invalid_props', 'props_too_large', 'invalid_traits',
  'invalid_ops', 'invalid_event_id', 'invalid_envelope', 'invalid_time', 'unencodable', 'too_large', 'buffer_full', 'closed',
];

// ---- what a leak looks like ---------------------------------------------------------------------

/** Every 8-character window of a secret: any substring of length >= 8 contains one. */
function windows(secret: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 8 <= secret.length; i++) out.push(secret.slice(i, i + 8));
  return out;
}

/** The secret as plain text, URL-encoded, base64, base64url and hex: a sink that re-encodes it is still a leak. */
function encodings(secret: string): string[] {
  const b = Buffer.from(secret, 'utf8');
  return [encodeURIComponent(secret), b.toString('base64'), b.toString('base64url'), b.toString('hex')];
}

class Sink {
  readonly #needles: string[];
  readonly #seen = new WeakSet();
  #strings = 0;

  constructor(secrets: readonly string[]) {
    this.#needles = secrets.flatMap((s) => [...windows(s), ...encodings(s)]);
  }

  get scanned(): number {
    return this.#strings;
  }

  /** Walks `value` (own properties, hidden ones, Error message/stack/cause, Map and Set members) for any needle. */
  scan(value: unknown, where: string): void {
    if (typeof value === 'string') {
      this.#strings++;
      for (const needle of this.#needles) {
        assert.ok(!value.includes(needle), `${where}: leaks "${needle.slice(0, 4)}…" (${String(needle.length)} chars of a secret)`);
      }
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    if (this.#seen.has(value)) return;
    this.#seen.add(value);
    if (value instanceof Error) {
      this.scan(value.message, `${where}.message`);
      this.scan(value.stack ?? '', `${where}.stack`);
      this.scan((value as { cause?: unknown }).cause, `${where}.cause`);
    }
    if (value instanceof Map) {
      for (const [k, v] of value) {
        this.scan(k, `${where}[key]`);
        this.scan(v, `${where}[value]`);
      }
    }
    if (value instanceof Set) {
      for (const v of value) this.scan(v, `${where}[member]`);
    }
    for (const key of Reflect.ownKeys(value)) {
      this.scan(typeof key === 'string' ? key : key.toString(), `${where} key`);
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc === undefined) continue;
      if ('value' in desc) this.scan(desc.value, `${where}.${String(key)}`);
      else if (desc.get !== undefined) {
        // An accessor is read like a host would read it; one that throws leaks nothing by throwing.
        try {
          this.scan(desc.get.call(value), `${where}.${String(key)} (getter)`);
        } catch {
          // nothing to scan
        }
      }
    }
  }

  /** The three string forms a host can reach a client or a config through. */
  /** Log arguments, the way a pino or console sink would render them, getters included. */
  scanLog(lines: readonly Line[], where: string): void {
    for (const [i, l] of lines.entries()) {
      this.scan([l.level, l.msg, l.fields], `${where} line ${String(i)}`);
      this.scan(inspect(l.fields, { showHidden: true, depth: null, getters: true }), `${where} line ${String(i)} inspect`);
      this.scan(inspect(l.msg, { showHidden: true, depth: null, getters: true }), `${where} line ${String(i)} msg inspect`);
    }
  }

  scanForms(value: unknown, where: string): void {
    this.scan(inspect(value, { showHidden: true, depth: null }), `${where}: util.inspect(showHidden, depth null)`);
    this.scan(inspect(value, { showHidden: true, depth: null, customInspect: false }), `${where}: util.inspect(customInspect off)`);
    this.scan(JSON.stringify(value), `${where}: JSON.stringify`);
    this.scan(String(value), `${where}: String()`);
    this.scan(`${String(value)} ${JSON.stringify(value)}`, `${where}: template`);
  }
}

interface Line {
  level: 'warn' | 'error' | 'debug';
  msg: string;
  fields: Record<string, unknown> | undefined;
}

function spyLogger(): { lines: Line[]; logger: Logger } {
  const lines: Line[] = [];
  return {
    lines,
    logger: {
      warn: (msg, fields) => lines.push({ level: 'warn', msg, fields }),
      error: (msg, fields) => lines.push({ level: 'error', msg, fields }),
      debug: (msg, fields) => lines.push({ level: 'debug', msg, fields }),
    },
  };
}

// ---- 1. the drop scenario: every drop code, with the secret inside the rejected values ----------

/** Invalid calls, one or more per drop code, each carrying the secret in the value it is rejected for. */
function invalidCalls(client: Shahin, secret: string): CallResult[] {
  const cyclic: Record<string, unknown> = { secret };
  cyclic['self'] = cyclic;
  return [
    client.track(`bad name ${secret}`),
    client.track('ok', undefined, { userId: ' ' }),
    client.identify(' '),
    client.identify('u'.repeat(300) + secret),
    client.track('ok', { secret }, { groups: { [`bad-type`]: secret } }),
    client.groupIdentify(secret, secret),
    client.groupLink('u', 'org', secret.repeat(8)),
    client.track('ok', { secret, SECRET: secret }),
    client.track('ok', { secret: secret.repeat(40) }),
    client.track('ok', { secret: 10n }),
    client.track('ok', cyclic),
    client.identify('u', { [secret]: { '': secret } }),
    client.identify('u', { ok: 1 }, { ops: { add: { x: secret } } }),
    client.identify('u', undefined, { ops: { bogus: secret } as never }),
    client.track('ok', undefined, { eventId: secret }),
    client.track('ok', undefined, { time: secret as never }),
    client.track('ok', undefined, { deviceId: 5 as never, clientIp: secret }),
    client.track('ok', undefined, 'options' as never),
    client.deleteUserProfile(secret.repeat(8)),
    client.deleteGroupProfile('Bad Type', secret),
  ];
}

function bounded(secret: string): { client: Shahin; lines: Line[]; flushes: FlushResult[]; transport: RecordingTransport } {
  const clock = fakeClock(NOW);
  const spy = spyLogger();
  const transport = new RecordingTransport();
  const flushes: FlushResult[] = [];
  const client = createClient(
    {
      collectorUrl: 'https://collector.test/', apiKey: API_KEY, privateKey: secret, logger: spy.logger,
      maxBufferedCalls: 30, maxRequestBytes: 400, onFlush: (r) => flushes.push(r),
    },
    { clock: clock.now, random: (n) => new Uint8Array(n).fill(3), transport: transport.send, autoFlush: false, jitter: () => 0, sleep: () => Promise.resolve() },
  );
  return { client, lines: spy.lines, flushes, transport };
}

async function dropScenario(t: TestContext, secret: string, others: readonly string[]): Promise<void> {
  const sink = new Sink([secret, ...others]);
  const { client, lines, flushes } = bounded(secret);
  const results = invalidCalls(client, secret);
  const codes = new Set<string>();
  for (const [i, r] of results.entries()) {
    assert.ok(!r.accepted, `invalid call #${String(i)} must be dropped`);
    codes.add(r.error.code);
    sink.scan(r.error, `drop #${String(i)} (${r.error.code})`);
  }
  // flush-time drop: a valid call too large for maxRequestBytes (400), the secret in its props
  assert.equal(client.track('big', { a: 'x'.repeat(600), b: secret }).accepted, true);
  // buffer_full: 30 calls buffered or pending is the bound
  for (let i = 0; i < 40; i++) {
    const r = client.deleteUserProfile(`user-${String(i)}`);
    if (!r.accepted) {
      codes.add(r.error.code);
      sink.scan(r.error, 'buffer_full drop');
    }
  }
  sink.scanForms(client, 'client');
  {
    const flushed = await client.flush();
    sink.scan(flushed, 'FlushResult');
    const closed = await client.close();
    sink.scan(closed, 'close FlushResult');
    const after = client.track('ok', { secret });
    assert.ok(!after.accepted);
    codes.add(after.error.code);
    sink.scan(after.error, 'closed drop');
    for (const code of ['too_large'] as const) {
      assert.ok(client.stats().droppedCalls[code] !== undefined, `the scenario must exercise ${code}`);
      codes.add(code);
    }
    assert.deepEqual([...codes].sort(), [...DROP_CODES].sort(), 'every drop code was exercised');
    sink.scanLog(lines, 'log');
    sink.scan(flushes, 'onFlush arguments');
    sink.scan(client.stats(), 'stats');
    sink.scanForms(client, 'client after close');
    assert.ok(lines.length > 0 && sink.scanned > 100, 'the scan looked at something');
    assert.ok(lines.some((l) => l.level === 'warn'), 'warnings were logged');
    t.diagnostic(`drop scenario: ${String(lines.length)} log lines, ${String(sink.scanned)} strings scanned`);
  }
}

test('secrecy: dropped calls, flush-time drops and a call after close never echo the private key', async (t) => {
  await dropScenario(t, PRIVATE, [INGEST]);
});

test('secrecy: the same, signing with an ingest key', async (t) => {
  const sink = new Sink([PRIVATE, INGEST]);
  const spy = spyLogger();
  const transport = new RecordingTransport();
  const client = createClient(
    { collectorUrl: 'https://collector.test/', apiKey: API_KEY, privateKey: PRIVATE, logger: spy.logger },
    { transport: transport.send, autoFlush: false, ingestKey: INGEST, jitter: () => 0, sleep: () => Promise.resolve() },
  );
  for (const r of invalidCalls(client, INGEST)) {
    assert.ok(!r.accepted);
    sink.scan(r.error, 'ingest drop');
  }
  for (const r of invalidCalls(client, PRIVATE)) {
    if (!r.accepted) sink.scan(r.error, 'private drop');
  }
  client.track('ok');
  sink.scan(await client.flush(), 'ingest FlushResult');
  sink.scan(await client.close(), 'ingest close');
  sink.scanLog(spy.lines, 'ingest log');
  sink.scanForms(client, 'ingest client');
  t.diagnostic(`ingest-key path: ${String(sink.scanned)} strings scanned`);
});

// ---- 2. the outage scenario on the real transport: a collector that echoes the key --------------

interface Collector {
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}

/** A local collector: `answer(n)` decides the n-th request (1-based). */
async function collector(answer: (n: number) => { status: number; body?: string; headers?: Record<string, string>; delayMs?: number }): Promise<Collector> {
  let n = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const a = answer(++n);
      const reply = (): void => {
        res.writeHead(a.status, { 'content-type': 'text/plain', ...a.headers });
        res.end(a.body ?? '');
      };
      if (a.delayMs === undefined) reply();
      else setTimeout(reply, a.delayMs);
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    requests: () => n,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => { resolve(); });
      }),
  };
}

async function outageScenario(t: TestContext, signingKey: string, ingest: boolean): Promise<void> {
  const sink = new Sink([PRIVATE, INGEST]);
  const spy = spyLogger();
  const flushes: FlushResult[] = [];
  const echo = `{"error":"unknown key ${signingKey}","again":"${signingKey}"}`;
  // 1-4: collector down (flush 1 ends pending); 5: rejects and echoes the key twice; then it answers,
  // slowly once, so close's deadline cuts an attempt.
  const server = await collector((n) => {
    if (n <= 4) return { status: 503, headers: { 'retry-after': '0' }, body: `down, key ${signingKey}` };
    if (n === 5) return { status: 400, body: echo };
    if (n === 7) return { status: 200, delayMs: 400 };
    return { status: 200 };
  });
  try {
    const client = createClient(
      {
        collectorUrl: server.url, apiKey: API_KEY, privateKey: PRIVATE, logger: spy.logger,
        // One request at a time: the scenario numbers the collector's answers in call order.
        retryBaseDelay: 1, retryMaxDelay: 2, maxInFlight: 1, onFlush: (r) => flushes.push(r),
      },
      { autoFlush: false, ...(ingest ? { ingestKey: INGEST } : {}) },
    );
    client.track('first');
    client.identify('user-1');
    const down = await client.flush();
    assert.equal(down.pending, 2, 'the outage leaves both requests pending');
    sink.scan(down, 'outage FlushResult');
    client.track('second');
    const rejected = await client.flush();
    assert.ok(rejected.rejected >= 1, 'the echoing rejection was seen');
    sink.scan(rejected, 'rejection FlushResult');
    const echoed = rejected.failures.map((f) => f.snippet).join('');
    assert.ok(echoed.includes('[redacted]'), 'the snippet kept a redaction marker where the key stood');
    client.track('third');
    const cut = await client.close({ timeoutMs: 40 });
    sink.scan(cut, 'deadline close FlushResult');
    const last = await client.close();
    sink.scan(last, 'final close FlushResult');
    sink.scanLog(spy.lines, 'outage log');
    sink.scan(flushes, 'outage onFlush arguments');
    sink.scan(client.stats(), 'outage stats');
    sink.scanForms(client, 'outage client');
    assert.ok(spy.lines.some((l) => l.msg.includes('still fails') || l.msg.includes('rejected')), 'the outage was logged');
    t.diagnostic(`${ingest ? 'ingest' : 'private'} key outage: ${String(spy.lines.length)} log lines, ${String(sink.scanned)} strings scanned, ${String(server.requests())} requests`);
  } finally {
    await server.close();
  }
}

test('secrecy: an outage and a rejection that echoes the key twice leave no trace of it', async (t) => {
  await outageScenario(t, PRIVATE, false);
});

test('secrecy: the same outage, signing with an ingest key', async (t) => {
  await outageScenario(t, INGEST, true);
});

// ---- 3. the default logger (console), the constructor's errors and the resolved config ----------

test('secrecy: the default console logger carries no key either', async (t) => {
  const sink = new Sink([PRIVATE, INGEST]);
  const printed: unknown[][] = [];
  const realWarn = console.warn;
  const realError = console.error;
  console.warn = (...args: unknown[]) => printed.push(args);
  console.error = (...args: unknown[]) => printed.push(args);
  try {
    const transport = new RecordingTransport([{ status: 400, body: 'nope' }]);
    const client = createClient(
      { collectorUrl: 'https://collector.test/', apiKey: API_KEY, privateKey: PRIVATE },
      { transport: transport.send, autoFlush: false },
    );
    for (const r of invalidCalls(client, PRIVATE)) if (!r.accepted) sink.scan(r.error, 'console drop');
    client.track('ok');
    sink.scan(await client.flush(), 'console FlushResult');
    await client.close();
    assert.ok(printed.length > 0, 'the default logger printed');
    sink.scan(printed, 'console output');
    for (const args of printed) sink.scan(inspect(args, { showHidden: true, depth: null, getters: true }), 'console output inspect');
  } finally {
    console.warn = realWarn;
    console.error = realError;
  }
  t.diagnostic(`console logger: ${String(printed.length)} printed lines scanned`);
});

test('secrecy: a key in the wrong option, or an unusable one, never reaches an error message', () => {
  const sink = new Sink([PRIVATE]);
  const good = { collectorUrl: 'https://collector.test/', apiKey: API_KEY, privateKey: PRIVATE };
  const attempts: Record<string, unknown>[] = [
    { ...good, apiKey: PRIVATE },
    { ...good, collectorUrl: PRIVATE },
    { ...good, collectorUrl: `https://${PRIVATE}@collector.test/` },
    { ...good, collectorUrl: `https://collector.test/?k=${PRIVATE}` },
    { ...good, logger: PRIVATE },
    { ...good, onFlush: PRIVATE },
    { ...good, agent: PRIVATE },
    { ...good, disabled: PRIVATE },
    { ...good, flushInterval: PRIVATE },
    { ...good, retryMaxAttempts: PRIVATE },
    { ...good, privateKey: { toString: () => PRIVATE } },
    { ...good, maxRequestBytes: Object.defineProperty({}, 'x', { get: () => PRIVATE }) },
  ];
  let refused = 0;
  for (const options of attempts) {
    try {
      new Shahin(options as never);
    } catch (error) {
      refused++;
      sink.scan(error, 'constructor error');
    }
  }
  assert.equal(refused, attempts.length, 'every bad config is refused');
});

test('secrecy: the resolved config and the client hide both keys from inspect, JSON and String', () => {
  const sink = new Sink([PRIVATE, INGEST]);
  const cfg = resolveConfig({ collectorUrl: 'https://collector.test/', apiKey: API_KEY, privateKey: PRIVATE });
  sink.scanForms(cfg, 'resolved config');
  assert.equal(cfg.privateKey(), PRIVATE, 'the accessor is the one way to the key');
  const client = createClient(
    { collectorUrl: 'https://collector.test/', apiKey: API_KEY, privateKey: PRIVATE },
    { autoFlush: false, ingestKey: INGEST, transport: new RecordingTransport().send },
  );
  sink.scanForms(client, 'client');
  assert.ok(sink.scanned > 5);
  // the window scan really bites: a sink handed the key finds it
  assert.throws(() => { new Sink([PRIVATE]).scan({ nested: [`x ${PRIVATE.slice(10, 30)} y`] }, 'canary'); }, /leaks/);
  assert.throws(() => { new Sink([PRIVATE]).scan(new Error(`oops ${Buffer.from(PRIVATE).toString('base64')}`), 'canary'); }, /leaks/);
});

test('secrecy: fake timers and clock are enough to drive close with a deadline without the key appearing', async () => {
  const sink = new Sink([PRIVATE]);
  const clock = fakeClock(NOW);
  const timers = fakeTimers(clock);
  const spy = spyLogger();
  const client = createClient(
    { collectorUrl: 'https://collector.test/', apiKey: API_KEY, privateKey: PRIVATE, logger: spy.logger },
    { clock: clock.now, transport: () => new Promise(() => undefined), autoFlush: false, setTimer: timers.set },
  );
  client.track('stuck');
  const closing = client.close({ timeoutMs: 100 });
  await new Promise((resolve) => setImmediate(resolve));
  timers.advance(100);
  const result = await closing;
  assert.equal(result.pending, 1);
  sink.scan(result, 'deadline result');
  sink.scanLog(spy.lines, 'deadline log');
  sink.scanForms(client, 'deadline client');
});
