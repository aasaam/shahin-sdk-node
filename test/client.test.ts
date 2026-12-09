import './support/trap';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClient, Shahin } from '../src/client';
import type { Internals } from '../src/client';
import { ShahinConfigError } from '../src/errors';
import type { DropCode } from '../src/errors';
import type { Logger } from '../src/log';
import type { AttemptOutcome, CallResult, Envelope, FlushResult, Transport } from '../src/types';
import { fakeClock, randomCursor, RecordingTransport } from './support/fakes';

const NOW = 1_790_000_000_000;
const KEY = 'private-key-secret';
/** Port 1 refuses at once: a client with the real transport must not reach out in these tests. */
const deadCollector = 'http://127.0.0.1:1/';
const base = { collectorUrl: 'https://collector.test/', apiKey: '000000000000', privateKey: KEY, logger: spyLogger().logger };
const EMPTY_RESULT: FlushResult = { sent: 0, rejected: 0, abandoned: 0, dropped: 0, pending: 0, buffered: 0, failures: [] };

interface LogLine {
  level: 'warn' | 'error';
  msg: string;
  fields: Record<string, unknown> | undefined;
}

function spyLogger(): { lines: LogLine[]; logger: Logger } {
  const lines: LogLine[] = [];
  return {
    lines,
    logger: {
      warn: (msg, fields) => lines.push({ level: 'warn', msg, fields }),
      error: (msg, fields) => lines.push({ level: 'error', msg, fields }),
    },
  };
}

/** Fixture-mode wait: returns at once, so no test sleeps for real. */
const noWait = (): Promise<void> => Promise.resolve();

/** A client on a fake clock, a counting random source and a recording transport, with a spy logger. */
function rig(options: Record<string, unknown> = {}, internals: Internals = {}) {
  const clock = fakeClock(NOW);
  const spy = spyLogger();
  const transport = new RecordingTransport();
  let drawn = 0;
  const random = (n: number): Uint8Array => {
    drawn += n;
    return new Uint8Array(n).fill(0x11);
  };
  const client = createClient(
    { ...base, logger: spy.logger, ...options },
    { clock: clock.now, random, transport: transport.send, autoFlush: false, jitter: () => 0, sleep: noWait, ...internals },
  );
  return { client, clock, transport, spy, drawn: () => drawn };
}

function codeOf(r: CallResult): DropCode | 'accepted' {
  return r.accepted ? 'accepted' : r.error.code;
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null) {
    Object.freeze(v);
    for (const child of Object.values(v)) deepFreeze(child);
  }
  return v;
}

test('the constructor rejects an unusable config', () => {
  assert.throws(() => new Shahin({ ...base, apiKey: 'short' }), ShahinConfigError);
});

test('createClient builds a Shahin and a failed build leaves no seam behind', async () => {
  assert.ok(createClient(base, { autoFlush: false }) instanceof Shahin);
  const sent: string[] = [];
  const transport: Transport = (req) => {
    sent.push(req.mode);
    return Promise.resolve({ kind: 'success', status: 200 });
  };
  assert.throws(() => createClient({ ...base, apiKey: 'bad' }, { transport }), ShahinConfigError);
  // The next public construction must not inherit the transport of the failed build. A refused
  // connection is no response, so retryable (wire.md 9): one attempt, then pending.
  const plain = new Shahin({ ...base, collectorUrl: deadCollector, retryMaxAttempts: 1 });
  plain.track('a_b');
  const res = await plain.flush();
  assert.deepEqual(sent, []);
  assert.deepEqual({ rejected: res.rejected, pending: res.pending, failures: res.failures }, { rejected: 0, pending: 1, failures: [] });
  // A pending request refs the automatic flush timer: close releases it.
  assert.equal((await plain.close()).pending, 1);
});

test('the public constructor ignores a second argument: internals only enter through createClient', async () => {
  const transport = new RecordingTransport();
  const Leaky = Shahin as unknown as new (o: unknown, i: unknown) => Shahin;
  const client = new Leaky({ ...base, collectorUrl: deadCollector, retryMaxAttempts: 1 }, { transport: transport.send });
  client.track('order_paid');
  await client.flush();
  assert.equal(transport.requests.length, 0);
  await client.close();
});

// ---- draws, sq and codes ------------------------------------------------------------------

test('a dropped call draws no random bytes and takes no sq', async () => {
  const clock = fakeClock(NOW);
  const cursor = randomCursor([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const transport = new RecordingTransport();
  const client = createClient(
    { ...base, logger: spyLogger().logger },
    { clock: clock.now, random: cursor.random, transport: transport.send, autoFlush: false },
  );
  assert.equal(codeOf(client.track('Bad Name')), 'invalid_name');
  assert.equal(codeOf(client.track('order_paid', { k: 1n })), 'unencodable');
  assert.equal(codeOf(client.track('order_paid', {}, { eventId: 'nope' })), 'invalid_event_id');
  assert.equal(codeOf(client.track('order_paid', {}, { time: 1.5 })), 'invalid_time');
  assert.equal(codeOf(client.identify(' ')), 'invalid_user_id');
  assert.equal(codeOf(client.groupLink('u', 'Bad Type!', 'x')), 'invalid_groups');
  assert.equal(codeOf(client.track('order_paid')), 'accepted');
  await client.flush();
  cursor.assertConsumed();
  const body = transport.requests[0]?.body as { en: { sq: number; id: string }[] };
  const ev = body.en[0];
  assert.ok(ev);
  assert.equal(ev.sq, 1);
  // The ten bytes 0..9 land after the 48-bit time: version 7 + r0, r1, variant 8 + r2, r3..r9.
  assert.match(ev.id, /-7001-8203-040506070809$/);
});

test('sq starts at 1 per instance and counts accepted tracks; state verbs take none', async () => {
  const a = rig();
  a.client.track('a_b');
  a.client.identify('u-1');
  a.client.track('a_b');
  const b = rig();
  b.client.track('a_b');
  await a.client.flush();
  await b.client.flush();
  const sqs = (t: RecordingTransport): number[] =>
    t.requests.flatMap((r) => ((r.body as { en?: { sq: number }[] }).en ?? []).map((e) => e.sq));
  assert.deepEqual(sqs(a.transport), [1, 2]);
  assert.deepEqual(sqs(b.transport), [1]);
});

test('a caller eventId draws no random bytes; a state verb draws ten', () => {
  const r = rig();
  r.client.track('a_b', {}, { eventId: '01A0C450-6C00-75D4-BB47-C8D2AACC580F' });
  assert.equal(r.drawn(), 0);
  r.client.deleteUserProfile('u');
  assert.equal(r.drawn(), 10);
});

test('options.time sets ts but not the id; null means not given', async () => {
  const r = rig();
  r.client.track('a_b', {}, { time: 5 });
  r.client.track('a_b', {}, { time: null });
  await r.client.flush();
  const en = (r.transport.requests[0]?.body as { en: { ts: number; id: string }[] }).en;
  const [e0, e1] = en;
  assert.ok(e0 && e1);
  assert.equal(e0.ts, 5);
  assert.equal(e1.ts, NOW);
  assert.equal(e0.id.slice(0, 13), e1.id.slice(0, 13), 'both ids carry the clock at the call');
});

test('every drop is returned as a ShahinDropError carrying code and verb, and is logged', () => {
  const r = rig();
  const res = r.client.groupIdentify('company', ' ');
  assert.ok(!res.accepted);
  assert.equal(res.error.code, 'invalid_groups');
  assert.equal(res.error.verb, 'groupIdentify');
  assert.equal(r.spy.lines.length, 1);
  assert.equal(r.spy.lines[0]?.fields?.['code'], 'invalid_groups');
  assert.deepEqual(r.client.stats().droppedCalls, { invalid_groups: 1 });
});

test('the verbs never throw on hostile arguments', () => {
  const r = rig();
  const bad: unknown[] = [undefined, null, 1, {}, [], Symbol('s'), () => 1];
  const c = r.client as unknown as Record<string, (...a: unknown[]) => CallResult>;
  for (const verb of ['track', 'identify', 'groupIdentify', 'groupLink', 'groupUnlink', 'deleteUserProfile', 'deleteGroupProfile']) {
    for (const x of bad) {
      for (const y of bad) assert.doesNotThrow(() => c[verb]?.(x, y, y, x));
    }
  }
  const hostile = new Proxy(
    {},
    {
      get: () => {
        throw new Error('boom');
      },
    },
  );
  assert.equal(codeOf(r.client.track('a_b', {}, hostile as never)), 'invalid_envelope');
});

// ---- inputs --------------------------------------------------------------------------------

test('deep-frozen inputs are accepted and never mutated', async () => {
  const r = rig();
  const props = deepFreeze({ plan: 'pro', nested: { a: [1, 2, { b: 3 }] }, value: 9, currency: 'IRR' });
  const groups = deepFreeze({ Company: ' acme ' });
  const options = deepFreeze({ deviceId: 'd', userId: 'u', clientIp: '1.2.3.4', clientUserAgent: 'ua', groups });
  const traits = deepFreeze({ name: 'x', deep: { y: [1] } });
  const ops = deepFreeze({ add: { orders: 1 }, append: { tags: 'a' }, unset: ['old'] });
  assert.equal(codeOf(r.client.track('a_b', props, options)), 'accepted');
  assert.equal(codeOf(r.client.identify('u', traits, deepFreeze({ ops }))), 'accepted');
  assert.equal(codeOf(r.client.groupIdentify('company', 'acme', traits, deepFreeze({ ops }))), 'accepted');
  assert.equal(codeOf(r.client.groupLink('u', 'company', 'acme', deepFreeze({ deviceId: 'd' }))), 'accepted');
  const res = await r.client.flush();
  assert.equal(res.rejected, 0);
  assert.equal(res.sent, 4);
});

test('interface-typed plain rows compile and are accepted as props, traits and operator maps', async () => {
  interface OrderRow {
    value: number;
    currency: string;
    plan: string;
  }
  interface AccountRow {
    plan: string;
    seats: number;
  }
  interface FirstSeen {
    first_seen: string;
  }
  const r = rig();
  const order: OrderRow = { value: 990, currency: 'IRR', plan: 'pro' };
  const row: AccountRow = { plan: 'pro', seats: 3 };
  const firsts: FirstSeen = { first_seen: '2026-11-07' };
  assert.equal(codeOf(r.client.track('order_paid', order)), 'accepted');
  assert.equal(codeOf(r.client.identify('u-1', row)), 'accepted');
  assert.equal(codeOf(r.client.groupIdentify('company', 'acme', row, { ops: { setOnce: firsts, add: { orders: 1 } } })), 'accepted');
  await r.client.flush();
  const [tracked, identified, grouped] = r.transport.requests.map((q) => q.body as Record<string, unknown>);
  const [event] = (tracked?.['en'] ?? []) as Record<string, unknown>[];
  assert.deepEqual([event?.['v'], event?.['cur'], event?.['pr']], [990, 'IRR', { plan: 'pro' }]);
  assert.deepEqual(identified?.['tr'], { plan: 'pro', seats: 3 });
  assert.deepEqual(grouped?.['tr'], { plan: 'pro', seats: 3 });
  assert.deepEqual(grouped['op'], { setOnce: { first_seen: '2026-11-07' }, add: { orders: 1 } });
});

test('traits must be a plain object: a class instance, an array, a Map, a Set, a Date or a primitive drops the call as invalid_traits', () => {
  class Account {
    plan = 'team';
  }
  const r = rig();
  const bad: [string, unknown][] = [
    ['class instance', new Account()],
    ['array', ['pro']],
    ['Map', new Map([['plan', 'pro']])],
    ['Set', new Set(['pro'])],
    ['Date', new Date(0)],
    ['string', 'pro'],
    ['number', 5],
  ];
  for (const [what, traits] of bad) {
    assert.equal(codeOf(r.client.identify('u-1', traits as object)), 'invalid_traits', what);
    assert.equal(codeOf(r.client.groupIdentify('company', 'acme', traits as object)), 'invalid_traits', what);
  }
  assert.equal(r.client.stats().droppedCalls.invalid_traits, bad.length * 2);
  assert.equal(r.client.stats().bufferedCalls, 0);
  // Spread a class instance into a plain object to send its fields.
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- the documented recipe: a plain copy of its fields
  assert.equal(codeOf(r.client.identify('u-1', { ...new Account() })), 'accepted');
});

test('props named ip, $ip, time and token arrive verbatim', async () => {
  const r = rig();
  r.client.track('a_b', { ip: '9.9.9.9', $ip: '8.8.8.8', time: 123, token: 'abc' });
  await r.client.flush();
  const body = r.transport.requests[0]?.body as { en: { pr: Record<string, unknown> }[]; ar: Record<string, unknown> };
  assert.deepEqual(body.en[0]?.pr, { ip: '9.9.9.9', $ip: '8.8.8.8', time: 123, token: 'abc' });
  assert.equal(body.ar['c_ip'], undefined, 'a prop named ip is never read as the client ip');
});

test('shahin_ props are dropped, the call succeeds, and one warning names the keys, not the values', () => {
  const r = rig();
  const res = r.client.track('a_b', { shahin_x: 'SECRET-VALUE', Shahin_Y: 'SECRET-2', ok: 1 });
  assert.equal(res.accepted, true);
  assert.equal(r.spy.lines.length, 1);
  assert.deepEqual(r.spy.lines[0]?.fields?.['keys'], ['shahin_x', 'Shahin_Y']);
  assert.ok(!JSON.stringify(r.spy.lines).includes('SECRET'));
});

// ---- envelope --------------------------------------------------------------------

test('envelope scalars must be strings without a lone surrogate; empty and undefined mean absent', () => {
  const r = rig();
  for (const field of ['deviceId', 'clientIp', 'clientUserAgent', 'userId']) {
    for (const bad of [5, true, {}, []]) {
      assert.equal(codeOf(r.client.track('a_b', {}, { [field]: bad })), 'invalid_envelope', field);
    }
    // A string with a lone surrogate: the envelope check, except userId, which checkUserId owns.
    assert.equal(codeOf(r.client.track('a_b', {}, { [field]: 'a\ud800' })), field === 'userId' ? 'invalid_user_id' : 'invalid_envelope', field);
    assert.equal(codeOf(r.client.track('a_b', {}, { [field]: '' })), 'accepted');
    assert.equal(codeOf(r.client.track('a_b', {}, { [field]: undefined })), 'accepted');
  }
  assert.equal(codeOf(r.client.identify('u', {}, { deviceId: 7 as never })), 'invalid_envelope');
  assert.equal(codeOf(r.client.deleteGroupProfile('t', 'i', { clientIp: [] as never })), 'invalid_envelope');
  assert.equal(codeOf(r.client.track('a_b', {}, 'text' as never)), 'invalid_envelope');
});

test('an envelope userId is checked only where it is used', () => {
  const r = rig();
  const bad = { userId: 5 } as never;
  assert.equal(codeOf(r.client.identify('u', undefined, bad)), 'accepted');
  assert.equal(codeOf(r.client.groupLink('u', 't', 'i', bad)), 'accepted');
  assert.equal(codeOf(r.client.groupUnlink('u', 't', 'i', bad)), 'accepted');
  assert.equal(codeOf(r.client.deleteUserProfile('u', bad)), 'accepted');
  assert.equal(codeOf(r.client.deleteGroupProfile('t', 'i', bad)), 'accepted');
  assert.equal(codeOf(r.client.groupIdentify('t', 'i', undefined, bad)), 'invalid_envelope');
  assert.equal(codeOf(r.client.track('a_b', {}, bad)), 'invalid_envelope');
});

test('a non-empty envelope userId goes through checkUserId on track and groupIdentify', async () => {
  const r = rig();
  const verbs: [string, (o: Record<string, unknown>) => CallResult][] = [
    ['track', (o) => r.client.track('a_b', {}, o)],
    ['groupIdentify', (o) => r.client.groupIdentify('company', 'acme', undefined, o)],
  ];
  for (const [verb, call] of verbs) {
    assert.equal(codeOf(call({ userId: 'x'.repeat(256) })), 'accepted', `${verb} 256 bytes`);
    assert.equal(codeOf(call({ userId: 'é'.repeat(128) })), 'accepted', `${verb} 256 bytes, multibyte`);
    assert.equal(codeOf(call({ userId: 'x'.repeat(257) })), 'invalid_user_id', `${verb} 257 bytes`);
    assert.equal(codeOf(call({ userId: 'é'.repeat(129) })), 'invalid_user_id', `${verb} 258 bytes, multibyte`);
    assert.equal(codeOf(call({ userId: '   ' })), 'invalid_user_id', `${verb} blank`);
    assert.equal(codeOf(call({ userId: '\u0085' })), 'invalid_user_id', `${verb} NEL is Go-blank`);
    assert.equal(codeOf(call({ userId: '' })), 'accepted', `${verb} empty is absent`);
    assert.equal(codeOf(call({ userId: null })), 'accepted', `${verb} null is absent`);
  }
  const dropped = r.client.stats().droppedCalls;
  assert.equal(dropped.invalid_user_id, 8);
  // An empty or null userId is absent: no `u` on the wire.
  const absent = rig();
  absent.client.track('a_b', {}, { userId: '' });
  absent.client.groupIdentify('company', 'acme', undefined, { userId: null });
  await absent.client.flush();
  const bodies = absent.transport.requests.map((q) => q.body as { u?: string });
  assert.equal(bodies.length, 2);
  assert.ok(bodies.every((b) => b.u === undefined));
});

test('options that are not a plain object drop the call with invalid_envelope, on every verb', () => {
  const r = rig();
  class Custom {
    readonly x = 1;
  }
  for (const bad of [[], [1], new Custom(), new Date(), new Map(), () => 1] as never[]) {
    assert.equal(codeOf(r.client.track('a_b', {}, bad)), 'invalid_envelope');
    assert.equal(codeOf(r.client.identify('u', {}, bad)), 'invalid_envelope');
    assert.equal(codeOf(r.client.groupIdentify('t', 'i', {}, bad)), 'invalid_envelope');
    assert.equal(codeOf(r.client.groupLink('u', 't', 'i', bad)), 'invalid_envelope');
    assert.equal(codeOf(r.client.groupUnlink('u', 't', 'i', bad)), 'invalid_envelope');
    assert.equal(codeOf(r.client.deleteUserProfile('u', bad)), 'invalid_envelope');
    assert.equal(codeOf(r.client.deleteGroupProfile('t', 'i', bad)), 'invalid_envelope');
  }
  assert.equal(codeOf(r.client.track('a_b', {}, Object.create(null) as never)), 'accepted');
});

test('the shared accepted result is frozen', () => {
  const r = rig();
  const res = r.client.track('a_b');
  assert.equal(res.accepted, true);
  assert.ok(Object.isFrozen(res));
  assert.throws(() => {
    (res as { accepted: boolean }).accepted = false;
  }, TypeError);
  assert.equal(r.client.track('a_b').accepted, true);
});

test('envelope values are forwarded verbatim, untrimmed', async () => {
  const r = rig();
  r.client.track('a_b', {}, { deviceId: ' dev ', userId: ' u ', clientIp: ' 1.2.3.4 ', clientUserAgent: ' UA ' });
  await r.client.flush();
  const body = r.transport.requests[0]?.body as { cid_std: string; u: string; ar: Record<string, unknown> };
  assert.equal(body.cid_std, ' dev ');
  assert.equal(body.u, ' u ');
  assert.equal(body.ar['c_ip'], ' 1.2.3.4 ');
  assert.equal(body.ar['c_ua'], ' UA ');
});

test('the positional userId wins on the state verbs; the envelope userId serves track and groupIdentify only', async () => {
  // One request at a time, so the attempts arrive in call order.
  const r = rig({ maxInFlight: 1 });
  const env = { userId: 'env-user', deviceId: 'dev' };
  r.client.identify('pos-1', undefined, env);
  r.client.groupLink('pos-2', 'company', 'acme', env);
  r.client.groupUnlink('pos-3', 'company', 'acme', env);
  r.client.deleteUserProfile('pos-4', env);
  r.client.deleteGroupProfile('company', 'acme', env);
  r.client.groupIdentify('company', 'acme', undefined, env);
  r.client.groupIdentify('company', 'acme', undefined, { deviceId: 'dev' });
  r.client.track('a_b', {}, env);
  await r.client.flush();
  const bodies = r.transport.requests.map((q) => q.body as { u?: string });
  assert.deepEqual(
    bodies.map((b) => b.u),
    ['pos-1', 'pos-2', 'pos-3', 'pos-4', undefined, 'env-user', undefined, 'env-user'],
  );
});

test('deleteUserProfile carries no g and deleteGroupProfile no u, whatever the envelope holds', async () => {
  const r = rig();
  // The types refuse a literal userId here; a spread or typed envelope may still carry one, and it is ignored.
  const env: Envelope = { userId: 'e' };
  r.client.deleteUserProfile('u', env);
  r.client.deleteGroupProfile('company', 'acme', env);
  await r.client.flush();
  const [del1, del2] = r.transport.requests.map((q) => q.body as Record<string, unknown>);
  assert.ok(del1 && !('g' in del1));
  assert.ok(del2 && !('u' in del2));
});

test('track groups become g; a state verb takes no per-call groups', async () => {
  const r = rig();
  r.client.track('a_b', {}, { groups: { Company: ' acme ' } });
  r.client.identify('u', undefined, { groups: { company: 'x' } } as never);
  await r.client.flush();
  const [t, i] = r.transport.requests.map((q) => q.body as Record<string, unknown>);
  assert.deepEqual(t?.['g'], { company: 'acme' });
  assert.ok(i && !('g' in i));
});

test('lone surrogates in a userId, a group id or a currency drop the call before it is buffered', () => {
  const r = rig();
  assert.equal(codeOf(r.client.identify('a\ud800')), 'invalid_user_id');
  assert.equal(codeOf(r.client.groupLink('u', 'company', 'x\udc00')), 'invalid_groups');
  assert.equal(codeOf(r.client.track('a_b', { currency: 'I\ud800' })), 'unencodable');
  assert.equal(r.client.stats().bufferedCalls, 0);
});

// ---- disabled, buffer bound ----------------------------------------------------------------

test('disabled validates and reports as usual, buffers nothing, and sends nothing', async () => {
  const r = rig({ disabled: true });
  assert.equal(codeOf(r.client.track('a_b')), 'accepted');
  assert.equal(codeOf(r.client.track('Bad')), 'invalid_name');
  assert.equal(codeOf(r.client.identify('u')), 'accepted');
  assert.equal(r.client.stats().bufferedCalls, 0);
  assert.deepEqual(await r.client.flush(), EMPTY_RESULT);
  assert.equal(r.transport.requests.length, 0);
});

test('a full buffer drops the newest call as buffer_full and draws nothing for it', () => {
  const r = rig({ maxBufferedCalls: 2 });
  assert.equal(codeOf(r.client.track('a_b')), 'accepted');
  assert.equal(codeOf(r.client.identify('u')), 'accepted');
  const drawn = r.drawn();
  assert.equal(codeOf(r.client.track('a_b')), 'buffer_full');
  assert.equal(r.drawn(), drawn);
  assert.equal(r.client.stats().bufferedCalls, 2);
});

// ---- flush ---------------------------------------------------------------------------------

test('flush sends the requests in call order and reports them', async () => {
  const r = rig();
  r.client.track('a_b');
  r.client.identify('u');
  r.client.track('a_b');
  const res = await r.client.flush();
  assert.deepEqual(r.transport.requests.map((q) => q.url.query['m']), ['e_named', 'identify_api', 'e_named']);
  assert.deepEqual(res, { ...EMPTY_RESULT, sent: 3 });
  assert.deepEqual(r.client.stats(), {
    sentCalls: 3,
    rejectedCalls: 0,
    abandonedCalls: 0,
    droppedCalls: {},
    bufferedCalls: 0,
    pendingCalls: 0,
    pendingRequests: 0,
    retries: 0,
  });
  assert.deepEqual(await r.client.flush(), EMPTY_RESULT);
});

test('flush-time drop logs use the public verb names, the same as call-time drops', async () => {
  // One client per verb: the logger throttles a code to one line per window.
  const calls: [string, (c: Shahin) => CallResult][] = [
    ['track', (c) => c.track('a_b')],
    ['identify', (c) => c.identify('u')],
    ['groupIdentify', (c) => c.groupIdentify('company', 'acme')],
    ['groupLink', (c) => c.groupLink('u', 'company', 'acme')],
    ['groupUnlink', (c) => c.groupUnlink('u', 'company', 'acme')],
    ['deleteUserProfile', (c) => c.deleteUserProfile('u')],
    ['deleteGroupProfile', (c) => c.deleteGroupProfile('company', 'acme')],
  ];
  for (const [verb, call] of calls) {
    const r = rig({ maxRequestBytes: 1 }); // nothing fits: the accepted call is dropped at flush
    assert.equal(call(r.client).accepted, true);
    const res = await r.client.flush();
    assert.equal(res.dropped, 1, verb);
    const line = r.spy.lines.find((l) => l.fields?.['code'] === 'too_large');
    assert.equal(line?.fields?.['verb'], verb);
  }
});

test('c_t is read once per flush from the clock', async () => {
  const r = rig();
  r.client.track('a_b');
  r.client.identify('u');
  r.clock.advance(5000);
  await r.client.flush();
  for (const q of r.transport.requests) {
    assert.equal((q.body as { ar: { c_t: number } }).ar.c_t, Math.floor((NOW + 5000) / 1000));
  }
});

test('ingestKey signs requests in place of the private key', async () => {
  const r = rig({}, { ingestKey: 'ingest-key' });
  r.client.track('a_b');
  await r.client.flush();
  assert.equal((r.transport.requests[0]?.body as { ar: { i_p: string } }).ar.i_p, 'ingest-key');
});

test('a rejected request is dropped with a failure line; a retryable one is retried within the flush', async () => {
  const outcomes: AttemptOutcome[] = [
    { kind: 'rejected', status: 422, snippet: 'bad body' },
    { kind: 'retryable', status: 503, cause: 'status', snippet: 'busy' },
    { kind: 'retryable', cause: 'network', snippet: '' },
  ];
  const r = rig({}, { transport: () => Promise.resolve(outcomes.shift() ?? { kind: 'success', status: 200 }) });
  r.client.track('a_b');
  r.client.identify('u');
  r.client.deleteUserProfile('u');
  const res = await r.client.flush();
  assert.deepEqual(res, {
    ...EMPTY_RESULT,
    sent: 2,
    rejected: 1,
    failures: [{ mode: 'e_named', status: 422, class: 'rejected', attempts: 1, calls: 1, snippet: 'bad body' }],
  });
  assert.ok(!JSON.stringify(r.spy.lines).includes('bad body'));
  const stats = r.client.stats();
  assert.deepEqual([stats.rejectedCalls, stats.sentCalls, stats.retries], [1, 2, 2]);
});

test('a transport that throws or rejects counts as rejected, is logged, and flush still resolves', async () => {
  const throwing: Transport = () => {
    throw new Error('sync throw');
  };
  const rejecting: Transport = () => Promise.reject(new Error('async reject'));
  for (const transport of [throwing, rejecting]) {
    const r = rig({}, { transport });
    r.client.track('a_b');
    const res = await r.client.flush();
    assert.equal(res.rejected, 1);
    assert.equal(r.spy.lines.some((l) => l.level === 'error' && l.fields?.['code'] === 'transport_contract_violation'), true);
  }
});

test('a call too large for maxRequestBytes is counted dropped and logged; the rest goes on', async () => {
  const r = rig({ maxRequestBytes: 700 });
  r.client.track('a_b', { big: 'x'.repeat(600) });
  r.client.track('a_b', { small: 1 });
  const res = await r.client.flush();
  assert.equal(res.dropped, 1);
  assert.equal(res.sent, 1);
  assert.deepEqual(r.client.stats().droppedCalls, { too_large: 1 });
  assert.equal(r.spy.lines.some((l) => l.fields?.['code'] === 'too_large'), true);
});

test('onFlush gets every flush result; a throwing onFlush is swallowed and logged', async () => {
  const seen: FlushResult[] = [];
  const r = rig({ onFlush: (x: FlushResult) => seen.push(x) });
  r.client.track('a_b');
  const res = await r.client.flush();
  assert.deepEqual(seen, [res]);
  const t = rig({
    onFlush: () => {
      throw new Error('hook');
    },
  });
  t.client.track('a_b');
  const out = await t.client.flush();
  assert.equal(out.sent, 1);
  assert.equal(t.spy.lines.some((l) => l.msg === 'a callback threw'), true);
});

test('a logger that throws never breaks a verb or a flush', async () => {
  const boom = (): never => {
    throw new Error('logger down');
  };
  const r = rig({ logger: { warn: boom, error: boom } });
  assert.equal(codeOf(r.client.track('Bad')), 'invalid_name');
  r.client.track('a_b');
  assert.equal((await r.client.flush()).sent, 1);
});

test('concurrent flushes run one at a time, in order, and never lose or duplicate a call', async () => {
  const order: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const transport: Transport = async (req) => {
    if (first) {
      first = false;
      await gate;
    }
    order.push(req.mode);
    return { kind: 'success', status: 200 };
  };
  // One request at a time: the order shows the flushes, not two requests of one flush racing.
  const r = rig({ maxInFlight: 1 }, { transport });
  r.client.track('a_b');
  const f1 = r.client.flush();
  r.client.identify('u');
  const f2 = r.client.flush();
  release();
  const [a, b] = await Promise.all([f1, f2]);
  assert.deepEqual(order, ['e_named', 'identify_api']);
  assert.equal(a.sent + b.sent, 2);
});

test('close flushes what is buffered', async () => {
  const r = rig();
  r.client.track('a_b');
  assert.equal((await r.client.close()).sent, 1);
});

// ---- logging -------------------------------------------------------------------------------

test('the private key never appears in any log line', async () => {
  const r = rig({}, { transport: () => Promise.resolve({ kind: 'rejected', status: 400, snippet: 'echo' }) });
  r.client.track('Bad', { secret: KEY });
  r.client.track('a_b', { shahin_k: KEY, v: KEY });
  r.client.identify(' ', { t: KEY });
  await r.client.flush();
  assert.ok(r.spy.lines.length > 0);
  assert.ok(!JSON.stringify(r.spy.lines).includes(KEY));
  assert.ok(!JSON.stringify(r.client).includes(KEY));
});

test('props_coerced: a Map or empty class instance prop is accepted with one warn per call naming keys, never values', async () => {
  class Secretive {
    describe(): string {
      return 'nothing own';
    }
  }
  const r = rig();
  const res = r.client.track('a_b', { m: new Map([['k', KEY]]), c: new Secretive(), ok: KEY });
  assert.equal(codeOf(res), 'accepted');
  const coerced = (): LogLine[] => r.spy.lines.filter((l) => l.fields?.['code'] === 'props_coerced');
  assert.equal(coerced().length, 1);
  assert.equal(coerced()[0]?.level, 'warn');
  assert.deepEqual(coerced()[0]?.fields, { code: 'props_coerced', verb: 'track', keys: ['m', 'c'] });
  assert.ok(!JSON.stringify(r.spy.lines).includes(KEY));
  r.client.track('a_b', { ok: 1 });
  assert.equal(coerced().length, 1, 'a clean call logs nothing');
  await r.client.flush();
  assert.deepEqual((r.transport.requests[0]?.body as { en: { pr: unknown }[] }).en[0]?.pr, { m: {}, c: {}, ok: KEY });
});

test('a class instance as props sends its fields, value and currency; an array is {} with one warning', async () => {
  class Order {
    value = 1200000;
    currency = 'IRR';
    plan = 'pro';
  }
  const r = rig();
  assert.equal(codeOf(r.client.track('a_b', new Order() as unknown as Record<string, unknown>)), 'accepted');
  assert.equal(codeOf(r.client.track('a_b', ['x'])), 'accepted');
  assert.equal(codeOf(r.client.track('a_b', 'text' as unknown as Record<string, unknown>)), 'accepted');
  const coerced = r.spy.lines.filter((l) => l.fields?.['code'] === 'props_coerced');
  assert.deepEqual(
    coerced.map((l) => l.fields),
    [{ code: 'props_coerced', verb: 'track', props: 'array' }],
    'one warning, for the array only: a primitive is {} silently',
  );
  await r.client.flush();
  const events = (r.transport.requests[0]?.body as { en: { v?: number; cur?: string; pr: unknown }[] }).en;
  assert.deepEqual(
    events.map((e) => [e.v, e.cur, e.pr]),
    [
      [1200000, 'IRR', { plan: 'pro' }],
      [undefined, undefined, {}],
      [undefined, undefined, {}],
    ],
  );
});

test('a non-loopback http collectorUrl logs exactly one warning at construction', () => {
  const r = rig({ collectorUrl: 'http://collector.example.com/' });
  assert.equal(r.spy.lines.length, 1);
  const line = r.spy.lines[0];
  assert.ok(line);
  assert.equal(line.level, 'warn');
  assert.equal(line.fields?.['code'], 'insecure_collector_url');
  assert.ok(!JSON.stringify(r.spy.lines).includes(KEY));
});

test('https and loopback http collectorUrls log nothing', () => {
  for (const url of [
    'https://collector.example.com/',
    'http://127.0.0.1:8080/',
    'http://localhost/',
    'http://LOCALHOST:3000/p/',
    'http://[::1]:8080/',
  ]) {
    assert.deepEqual(rig({ collectorUrl: url }).spy.lines, [], url);
  }
});

test('the default logger writes drops through the console, rate-limited', () => {
  const written: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => {
    written.push(a);
  };
  try {
    const clock = fakeClock(NOW);
    const noLogger = { collectorUrl: base.collectorUrl, apiKey: base.apiKey, privateKey: KEY };
    const client = createClient(noLogger, { clock: clock.now, autoFlush: false });
    client.track('Bad');
    client.track('Bad');
    assert.equal(written.length, 1);
    assert.equal((written[0]?.[1] as { code: string }).code, 'invalid_name');
  } finally {
    console.warn = warn;
  }
});

// ---- logging and recovery -----------------------------------------------------------------

test('a host logger sees 1 line for 100 identical drops and 1 for 100 reserved-prop calls', () => {
  const r = rig();
  for (let i = 0; i < 100; i++) r.client.track('Bad Name');
  for (let i = 0; i < 100; i++) r.client.track('a_b', { shahin_x: 1 });
  assert.equal(r.spy.lines.length, 2);
  r.clock.advance(10_000);
  r.client.track('Bad Name');
  assert.equal(r.spy.lines.length, 3);
  assert.equal(r.spy.lines[2]?.fields?.['suppressed'], 99);
});

test('a transport answering undefined once is rejected, and the next flush sends', async () => {
  let n = 0;
  const transport = ((): Promise<AttemptOutcome> => {
    n++;
    return Promise.resolve((n === 1 ? undefined : { kind: 'success', status: 200 }) as unknown as AttemptOutcome);
  }) as Transport;
  const r = rig({}, { transport });
  r.client.track('a_b');
  const first = await r.client.flush();
  assert.equal(first.rejected, 1);
  assert.equal(first.failures.length, 1);
  r.client.track('a_b');
  const second = await r.client.flush();
  assert.equal(second.sent, 1);
  assert.equal(codeOf(r.client.track('a_b')), 'accepted');
});

test('a transport that throws synchronously once leaves later flushes working', async () => {
  let n = 0;
  const transport: Transport = () => {
    n++;
    if (n === 1) throw new Error('once');
    return Promise.resolve({ kind: 'success', status: 200 });
  };
  const r = rig({}, { transport });
  r.client.track('a_b');
  assert.equal((await r.client.flush()).rejected, 1);
  r.client.track('a_b');
  assert.equal((await r.client.flush()).sent, 1);
  assert.equal((await r.client.close()).sent, 0);
});

test('a clock that throws once during a flush loses nothing silently and the next flush sends', async () => {
  let armed = false;
  let t = NOW;
  const clock = (): number => {
    if (armed) {
      armed = false;
      throw new Error('clock');
    }
    return t++;
  };
  const r = rig({}, { clock });
  r.client.track('a_b');
  armed = true;
  const first = await r.client.flush();
  assert.equal(first.rejected, 1);
  assert.deepEqual(first.failures.map((f) => f.calls), [1]);
  r.client.track('a_b');
  assert.equal((await r.client.flush()).sent, 1);
});

test('null counts as absent for every optional field', async () => {
  const r = rig();
  const all = { deviceId: null, userId: null, clientIp: null, clientUserAgent: null, groups: null, eventId: null, time: null, ops: null };
  assert.equal(codeOf(r.client.track('a_b', null, all as never)), 'accepted');
  assert.equal(codeOf(r.client.identify('u', null, all as never)), 'accepted');
  assert.equal(codeOf(r.client.groupIdentify('t', 'i', null, all as never)), 'accepted');
  assert.equal(codeOf(r.client.groupLink('u', 't', 'i', all as never)), 'accepted');
  assert.equal(codeOf(r.client.groupUnlink('u', 't', 'i', all as never)), 'accepted');
  assert.equal(codeOf(r.client.deleteUserProfile('u', all as never)), 'accepted');
  assert.equal(codeOf(r.client.deleteGroupProfile('t', 'i', all as never)), 'accepted');
  for (const field of Object.keys(all)) {
    assert.equal(codeOf(r.client.track('a_b', {}, { [field]: null })), 'accepted', field);
  }
  const res = await r.client.flush();
  assert.equal(res.rejected, 0);
  const first = r.transport.requests[0]?.body as Record<string, unknown>;
  assert.ok(!('cid_std' in first) && !('u' in first) && !('g' in first));
});

test('a 413 rejects that request alone; later flushes keep the full batch size', async () => {
  const transport = new RecordingTransport([{ status: 413 }]);
  const { client } = rig({}, { transport: transport.send });
  const sizes = (): number[] => transport.requests.map((r) => ((r.body as { en: unknown[] }).en).length);
  for (let i = 0; i < 150; i++) client.track('e', { i }, { deviceId: 'd' });
  const first = await client.flush();
  assert.equal(first.rejected, 1);
  assert.equal(first.sent, 1);
  for (let i = 0; i < 150; i++) client.track('e', { i }, { deviceId: 'd' });
  await client.flush();
  assert.deepEqual(sizes(), [100, 50, 100, 50]);
});

test('a prop named ip stays a prop and never becomes the client address', async () => {
  const { client, transport } = rig();
  client.track('e', { ip: '5.6.7.8' }, { deviceId: 'd' });
  await client.flush();
  const body = transport.requests[0]?.body as { en: { pr: unknown }[]; ar: Record<string, unknown> };
  assert.match(JSON.stringify(body.en[0]?.pr), /5\.6\.7\.8/);
  assert.notEqual(body.ar['c_ip'], '5.6.7.8');
});
