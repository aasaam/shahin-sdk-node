import './support/trap';

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { TestContext } from 'node:test';
import { inspect } from 'node:util';

import fc from 'fast-check';

import { createClient, Shahin } from '../src/client';
import type { Internals } from '../src/client';
import { LIFETIME_ATTEMPTS } from '../src/delivery';
import { ShahinConfigError, ShahinDropError } from '../src/errors';
import type { Logger } from '../src/log';
import type { AttemptOutcome, CallResult, FlushResult, Stats, Transport } from '../src/types';
import { fakeClock, fakeTimers } from './support/fakes';
import type { FakeClock, FakeTimers } from './support/fakes';
import { HOSTILE_LEAVES, keyArb, leaf, materialize, num, objSpecArb, PLAIN_LEAVES, specArb, str } from './support/hostile';
import type { Spec } from './support/hostile';

// ---- configuration: fixed seed, at least 2,000 runs per property --------------------------------

const MIN_RUNS = 2000;
const SEED = Number(process.env['FC_SEED'] ?? 20261107);
const RUNS = Math.max(MIN_RUNS, Number(process.env['FC_RUNS'] ?? MIN_RUNS));
const PARAMS: fc.Parameters<unknown> = { seed: SEED, numRuns: RUNS, includeErrorInReport: true };

function note(t: TestContext, what: string): void {
  t.diagnostic(`${what}: fast-check seed ${String(SEED)} (FC_SEED), ${String(RUNS)} runs (FC_RUNS)`);
}

// ---- an unhandled rejection inside a property fails that property, with its counterexample ------

const loose: string[] = [];
process.on('unhandledRejection', (reason) => {
  loose.push(`unhandledRejection: ${String(reason)}`);
});
process.on('uncaughtException', (error) => {
  loose.push(`uncaughtException: ${String(error)}`);
});

/** FUZZ_STATS=1 prints what the generators actually reached, so a property cannot pass by never hitting the interesting paths. */
const tally = new Map<string, number>();
function count(what: string, n = 1): void {
  tally.set(what, (tally.get(what) ?? 0) + n);
}
after(() => {
  if (process.env['FUZZ_STATS'] === '1') console.log([...tally.entries()].sort().map(([k, v]) => `${k}=${String(v)}`).join('\n'));
});

const settleLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Start of a run: leftovers of a previous (failed, shrunk) run must not be blamed on this one. */
function resetLoose(): void {
  loose.length = 0;
}

async function assertNothingLoose(): Promise<void> {
  await settleLoop();
  const found = loose.splice(0);
  assert.deepEqual(found, [], 'an unhandled rejection or exception escaped');
}

// ---- shared helpers -----------------------------------------------------------------------------

const NOW = 1_790_000_000_000;
const quiet: Logger = { warn: () => undefined, error: () => undefined, debug: () => undefined };
const instantSleep = (clock: FakeClock) => (ms: number): Promise<void> => {
  clock.advance(ms);
  return Promise.resolve();
};

const DROP_CODES = new Set([
  'invalid_name', 'invalid_user_id', 'invalid_groups', 'invalid_props', 'props_too_large', 'invalid_traits',
  'invalid_ops', 'invalid_event_id', 'invalid_envelope', 'invalid_time', 'unencodable', 'too_large', 'buffer_full', 'closed',
]);

/** Accepted calls = sent + rejected + abandoned + flush-time drops + pending + buffered. */
function assertConserved(stats: Stats, accepted: number, callTimeDrops: number, where: string): void {
  const allDrops = Object.values(stats.droppedCalls).reduce<number>((a, b) => a + b, 0);
  const accounted =
    stats.sentCalls + stats.rejectedCalls + stats.abandonedCalls + (allDrops - callTimeDrops) + stats.pendingCalls + stats.bufferedCalls;
  assert.equal(accounted, accepted, `conservation broke ${where}: ${JSON.stringify(stats)} vs ${String(accepted)} accepted`);
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function hasLoneSurrogate(s: string): boolean {
  return LONE_SURROGATE.test(s);
}

function assertNoLoneSurrogate(v: unknown, where: string): void {
  if (typeof v === 'string') assert.ok(!hasLoneSurrogate(v), `${where}: a string holds a lone surrogate`);
  else if (Array.isArray(v)) v.forEach((x: unknown) => { assertNoLoneSurrogate(x, where); });
  else if (typeof v === 'object' && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      assert.ok(!hasLoneSurrogate(k), `${where}: a key holds a lone surrogate`);
      assertNoLoneSurrogate(x, where);
    }
  }
}

/** The bytes sent are UTF-8 that parses as JSON, with no lone surrogate and no replacement character the input never held. */
function assertWireBody(body: Buffer, inputHadReplacement: boolean, where: string): void {
  const text = body.toString('utf8');
  assert.ok(Buffer.from(text, 'utf8').equals(body), `${where}: the body is not valid UTF-8`);
  const parsed: unknown = JSON.parse(text);
  assertNoLoneSurrogate(parsed, where);
  if (!inputHadReplacement) assert.ok(!text.includes('�'), `${where}: a replacement character appeared (a lone surrogate was silently re-encoded)`);
}

function assertFlushResult(r: FlushResult): void {
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.failures), 'FlushResult is frozen');
  for (const n of [r.sent, r.rejected, r.abandoned, r.dropped, r.pending, r.buffered]) {
    assert.ok(Number.isSafeInteger(n) && n >= 0, 'FlushResult counts are non-negative integers');
  }
  assert.equal(r.failures.length, r.rejected + r.abandoned, 'one failure per rejected or abandoned request');
  for (const f of r.failures) assert.ok(Object.isFrozen(f), 'a failure is frozen');
}

// ---- input fuzz: arbitrary arguments to every verb ----------------------------------------------

const VALID_UUID7 = '018f1c2e-4b3a-7c1d-8e2f-0a1b2c3d4e5f';

const nameArb: fc.Arbitrary<Spec> = fc.oneof(
  { weight: 6, arbitrary: fc.stringMatching(/^[a-z][a-z0-9_]{0,39}$/).map(str) },
  { weight: 1, arbitrary: fc.constantFrom('shahin_x', '', 'A', 'a'.repeat(41), 'a\ud800').map(str) },
  { weight: 3, arbitrary: specArb },
);
const idArb: fc.Arbitrary<Spec> = fc.oneof(
  { weight: 6, arbitrary: fc.string({ minLength: 1, maxLength: 12 }).map(str) },
  { weight: 1, arbitrary: fc.constantFrom(' ', 'a\ud800', 'é'.repeat(200)).map(str) },
  { weight: 3, arbitrary: specArb },
);
const typeArb: fc.Arbitrary<Spec> = fc.oneof(
  { weight: 6, arbitrary: fc.stringMatching(/^[a-z0-9_]{1,31}$/).map(str) },
  { weight: 1, arbitrary: fc.constantFrom(' Org ', 'ORG', 'a-b', '').map(str) },
  { weight: 3, arbitrary: specArb },
);
const dictArb: fc.Arbitrary<Spec> = fc.oneof({ weight: 6, arbitrary: objSpecArb }, { weight: 3, arbitrary: specArb });

const groupsSpec: fc.Arbitrary<Spec> = fc.oneof(
  { weight: 4, arbitrary: fc.array(fc.tuple(typeArbKey(), idArb), { maxLength: 3 }).map((entries): Spec => ({ k: 'obj', entries })) },
  { weight: 2, arbitrary: specArb },
);
function typeArbKey(): fc.Arbitrary<string> {
  return fc.oneof(fc.stringMatching(/^[a-z0-9_]{1,31}$/), keyArb);
}

const opsSpec: fc.Arbitrary<Spec> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .array(fc.tuple(fc.constantFrom('setOnce', 'add', 'append', 'union', 'remove', 'unset', 'nope'), fc.oneof(objSpecArb, specArb)), { maxLength: 4 })
      .map((entries): Spec => ({ k: 'obj', entries })),
  },
  { weight: 2, arbitrary: specArb },
);

const optionEntry: fc.Arbitrary<[string, Spec]> = fc.oneof(
  fc.tuple(fc.constantFrom('deviceId', 'clientIp', 'clientUserAgent', 'userId'), fc.oneof(idArb, specArb)),
  fc.tuple(fc.constant('groups'), groupsSpec),
  fc.tuple(fc.constant('eventId'), fc.oneof(fc.constantFrom(VALID_UUID7, VALID_UUID7.toUpperCase(), 'nope').map(str), specArb)),
  fc.tuple(fc.constant('time'), fc.oneof(fc.integer().map(num), fc.constantFrom(NOW, -1, 2 ** 53, 1.5).map(num), specArb)),
  fc.tuple(fc.constant('ops'), opsSpec),
  fc.tuple(keyArb, specArb),
);

const optionsArb: fc.Arbitrary<Spec> = fc.oneof(
  { weight: 7, arbitrary: fc.array(optionEntry, { maxLength: 5 }).map((entries): Spec => ({ k: 'obj', entries })) },
  { weight: 3, arbitrary: specArb },
  { weight: 1, arbitrary: fc.constant<Spec>({ k: 'leaf', t: 'undefined' }) },
);

type CallSpec =
  | { verb: 'track'; a: [Spec, Spec, Spec] }
  | { verb: 'identify'; a: [Spec, Spec, Spec] }
  | { verb: 'groupIdentify'; a: [Spec, Spec, Spec, Spec] }
  | { verb: 'groupLink'; a: [Spec, Spec, Spec, Spec] }
  | { verb: 'groupUnlink'; a: [Spec, Spec, Spec, Spec] }
  | { verb: 'deleteUserProfile'; a: [Spec, Spec] }
  | { verb: 'deleteGroupProfile'; a: [Spec, Spec, Spec] };

const callArb: fc.Arbitrary<CallSpec> = fc.oneof(
  fc.tuple(nameArb, dictArb, optionsArb).map(([a, b, c]): CallSpec => ({ verb: 'track', a: [a, b, c] })),
  fc.tuple(idArb, dictArb, optionsArb).map(([a, b, c]): CallSpec => ({ verb: 'identify', a: [a, b, c] })),
  fc.tuple(typeArb, idArb, dictArb, optionsArb).map(([a, b, c, d]): CallSpec => ({ verb: 'groupIdentify', a: [a, b, c, d] })),
  fc.tuple(idArb, typeArb, idArb, optionsArb).map(([a, b, c, d]): CallSpec => ({ verb: 'groupLink', a: [a, b, c, d] })),
  fc.tuple(idArb, typeArb, idArb, optionsArb).map(([a, b, c, d]): CallSpec => ({ verb: 'groupUnlink', a: [a, b, c, d] })),
  fc.tuple(idArb, optionsArb).map(([a, b]): CallSpec => ({ verb: 'deleteUserProfile', a: [a, b] })),
  fc.tuple(typeArb, idArb, optionsArb).map(([a, b, c]): CallSpec => ({ verb: 'deleteGroupProfile', a: [a, b, c] })),
);

type Verb = CallSpec['verb'];

/** One verb call with already-built arguments. */
function callVerb(client: Shahin, verb: Verb, args: unknown[]): CallResult {
  const m = args as [never, never, never, never];
  switch (verb) {
    case 'track': return client.track(m[0], m[1], m[2]);
    case 'identify': return client.identify(m[0], m[1], m[2]);
    case 'groupIdentify': return client.groupIdentify(m[0], m[1], m[2], m[3]);
    case 'groupLink': return client.groupLink(m[0], m[1], m[2], m[3]);
    case 'groupUnlink': return client.groupUnlink(m[0], m[1], m[2], m[3]);
    case 'deleteUserProfile': return client.deleteUserProfile(m[0], m[1]);
    case 'deleteGroupProfile': return client.deleteGroupProfile(m[0], m[1], m[2]);
  }
}

/** The same call with every argument freshly built (the hostile objects are never shared between runs). */
function invoke(client: Shahin, c: CallSpec): CallResult {
  return callVerb(client, c.verb, c.a.map(materialize));
}

interface Capture {
  transport: Transport;
  bodies: Buffer[];
}

/** A collector that accepts everything and keeps the bytes it was sent. */
function capture(): Capture {
  const bodies: Buffer[] = [];
  return {
    bodies,
    transport: (req) => {
      bodies.push(Buffer.from(req.body));
      return Promise.resolve({ kind: 'success', status: 200 });
    },
  };
}

const configArb = fc.record({
  maxBufferedCalls: fc.constantFrom(2, 5, 10_000),
  maxRequestBytes: fc.constantFrom(300, 700, 2_097_152),
});

function seams(clock: FakeClock, timers: FakeTimers, transport: Transport): Internals {
  // Every draw differs, so no two calls share an event id (the delivery watch identifies a request by its ids).
  let draws = 0;
  return {
    clock: clock.now,
    random: (n) => {
      draws++;
      const out = new Uint8Array(n).fill(7);
      out[n - 1] = draws % 256;
      out[n - 2] = Math.floor(draws / 256) % 256;
      return out;
    },
    transport,
    autoFlush: false,
    jitter: () => 0,
    sleep: instantSleep(clock),
    setTimer: timers.set,
  };
}

async function runCalls(calls: readonly CallSpec[], cfg: { maxBufferedCalls: number; maxRequestBytes: number }): Promise<void> {
  resetLoose();
  const clock = fakeClock(NOW);
  const timers = fakeTimers(clock);
  const cap = capture();
  const client = createClient(
    { collectorUrl: 'https://c.test/', apiKey: 'abcdefghijkl', privateKey: 'k-private', logger: quiet, ...cfg },
    seams(clock, timers, cap.transport),
  );
  let accepted = 0;
  let dropped = 0;
  for (const c of calls) {
    const before = client.stats().bufferedCalls;
    let result: CallResult;
    try {
      result = invoke(client, c);
    } catch (error) {
      throw new Error(`${c.verb} threw: ${String(error)}`, { cause: error });
    }
    assert.equal(typeof result, 'object');
    const after = client.stats().bufferedCalls;
    count(`call.${c.verb}.${result.accepted ? 'accepted' : result.error.code}`);
    if (result.accepted) {
      accepted++;
      assert.equal(after, before + 1, `${c.verb}: an accepted call must buffer exactly one call`);
    } else {
      dropped++;
      assert.equal(after, before, `${c.verb}: a dropped call must buffer nothing`);
      assert.ok(result.error instanceof ShahinDropError, 'a drop carries a ShahinDropError');
      assert.ok(DROP_CODES.has(result.error.code), `unknown drop code ${result.error.code}`);
      assert.ok(!result.error.message.includes('\n    at '), 'the message holds no stack');
    }
  }
  assertConserved(client.stats(), accepted, dropped, 'before the flush');
  const flushed = await client.flush();
  assertFlushResult(flushed);
  count('flush.sent', flushed.sent);
  count('flush.dropped', flushed.dropped);
  assertConserved(client.stats(), accepted, dropped, 'after the flush');
  const inputHadReplacement = inspect(calls, { depth: null, maxStringLength: null, maxArrayLength: null }).includes('\ufffd');
  cap.bodies.forEach((b, i) => { assertWireBody(b, inputHadReplacement, `request ${String(i)}`); });
  const closed = await client.close();
  assertFlushResult(closed);
  assertConserved(client.stats(), accepted, dropped, 'after close');
  await assertNothingLoose();
}

test('fuzz: no verb throws, whatever it is given (all verbs, mixed sequences)', async (t) => {
  note(t, 'verbs');
  await fc.assert(
    fc.asyncProperty(fc.array(callArb, { minLength: 1, maxLength: 8 }), configArb, runCalls),
    PARAMS,
  );
});

for (const verb of ['track', 'identify', 'groupIdentify', 'groupLink', 'groupUnlink', 'deleteUserProfile', 'deleteGroupProfile'] as const) {
  test(`fuzz: ${verb} alone survives hostile arguments`, async (t) => {
    note(t, verb);
    await fc.assert(
      fc.asyncProperty(fc.array(callArb.filter((c) => c.verb === verb), { minLength: 1, maxLength: 3 }), configArb, runCalls),
      PARAMS,
    );
  });
}

// ---- exhaustive table: every verb x every argument and option slot x every hostile leaf ----------

const optionsBase = (): Record<string, unknown> => ({
  deviceId: 'dev', userId: 'user', clientIp: '1.1.1.1', clientUserAgent: 'ua', groups: { org: 'o1' }, eventId: VALID_UUID7, time: NOW,
  ops: { setOnce: { so: 1 }, add: { n: 1 }, append: { l1: 1 }, union: { l2: 1 }, remove: { l3: 1 }, unset: ['u1'] },
});
const traitsBase = (): Record<string, unknown> => ({ a: 1, nested: { b: 'x' }, list: [1, 2] });

/** A fully valid argument list per verb: the baseline in which one slot at a time is replaced. */
const TABLE_ARGS: Record<Verb, () => unknown[]> = {
  track: () => ['evt', traitsBase(), optionsBase()],
  identify: () => ['user', traitsBase(), optionsBase()],
  groupIdentify: () => ['org', 'o1', traitsBase(), optionsBase()],
  groupLink: () => ['user', 'org', 'o1', optionsBase()],
  groupUnlink: () => ['user', 'org', 'o1', optionsBase()],
  deleteUserProfile: () => ['user', optionsBase()],
  deleteGroupProfile: () => ['org', 'o1', optionsBase()],
};

type Path = (string | number)[];

/** Every position in an argument list: each argument, and everything nested inside it. */
function pathsOf(node: unknown, at: Path = []): Path[] {
  const here: Path[] = at.length === 0 ? [] : [at];
  if (typeof node !== 'object' || node === null) return here;
  const children = Array.isArray(node) ? node.map((_v, i): string | number => i) : Object.keys(node);
  return [...here, ...children.flatMap((k) => pathsOf((node as Record<string | number, unknown>)[k], [...at, k]))];
}

function setAt(root: unknown[], path: Path, value: unknown): void {
  let holder: Record<string | number, unknown> = root as unknown as Record<string | number, unknown>;
  for (const k of path.slice(0, -1)) holder = holder[k] as Record<string | number, unknown>;
  const last = path.at(-1);
  if (last !== undefined) holder[last] = value;
}

test('fuzz table: every verb, every argument and option slot, every hostile leaf: a CallResult, never a throw', async (t) => {
  let calls = 0;
  for (const verb of Object.keys(TABLE_ARGS) as Verb[]) {
    resetLoose();
    const clock = fakeClock(NOW);
    const cap = capture();
    const client = createClient(
      { collectorUrl: 'https://c.test/', apiKey: 'abcdefghijkl', privateKey: 'k-private', logger: quiet, maxBufferedCalls: 1_000_000 },
      seams(clock, fakeTimers(clock), cap.transport),
    );
    const make = TABLE_ARGS[verb];
    const baseline = callVerb(client, verb, make());
    assert.ok(baseline.accepted, `${verb}: the baseline arguments must be valid, or the table masks every slot`);
    let accepted = 1;
    let dropped = 0;
    for (const path of pathsOf(make())) {
      for (const tag of [...PLAIN_LEAVES, ...HOSTILE_LEAVES]) {
        const args = make();
        setAt(args, path, leaf(tag));
        let result: CallResult;
        try {
          result = callVerb(client, verb, args);
        } catch (error) {
          throw new Error(`${verb} threw with ${tag} at ${path.join('.')}: ${String(error)}`, { cause: error });
        }
        assert.ok(typeof result === 'object' && typeof result.accepted === 'boolean', `${verb} ${tag} at ${path.join('.')}: not a CallResult`);
        if (result.accepted) accepted++;
        else dropped++;
        calls++;
      }
    }
    assertConserved(client.stats(), accepted, dropped, `${verb} table before flush`);
    assertFlushResult(await client.flush());
    assertConserved(client.stats(), accepted, dropped, `${verb} table after flush`);
    cap.bodies.forEach((b, i) => { assertWireBody(b, false, `${verb} table request ${String(i)}`); });
    await client.close();
    await assertNothingLoose();
  }
  assert.ok(calls > 2000, `the table must cover thousands of calls, covered ${String(calls)}`);
  t.diagnostic(`exhaustive table: ${String(calls)} calls`);
});

test('fuzz: close() and the constructor survive hostile options', async (t) => {
  note(t, 'close and constructor options');
  await fc.assert(
    fc.asyncProperty(specArb, specArb, async (closeOptions, ctorOptions) => {
      resetLoose();
      const clock = fakeClock(NOW);
      const timers = fakeTimers(clock);
      const cap = capture();
      const client = createClient(
        { collectorUrl: 'https://c.test/', apiKey: 'abcdefghijkl', privateKey: 'k-private', logger: quiet },
        seams(clock, timers, cap.transport),
      );
      client.track('e');
      const done = client.close(materialize(closeOptions) as never);
      assertFlushResult(await done);
      // The constructor may refuse hostile options, and only with a ShahinConfigError.
      try {
        createClient(materialize(ctorOptions) as never, { autoFlush: false });
      } catch (error) {
        assert.ok(error instanceof ShahinConfigError, `the constructor threw ${String(error)}`);
      }
      await assertNothingLoose();
    }),
    PARAMS,
  );
});

// ---- transport fuzz -----------------------------------------------------------------------------

type Behaviour =
  | { t: 'ok'; status: number }
  | { t: 'retry'; cause: 'network' | 'timeout' | 'status'; status: number | null; ra: number | null }
  | { t: 'reject'; status: number }
  | { t: 'undefined' }
  | { t: 'null' }
  | { t: 'string' }
  | { t: 'wrongKind'; kind: string }
  | { t: 'throw' }
  | { t: 'throwNonError' }
  | { t: 'rejectPromise' }
  | { t: 'rejectNonError' }
  | { t: 'slow'; ticks: number }
  | { t: 'never' };

const RETRY_AFTER = [0, 1, 5, 999, 5000, 60_000, 2 ** 31 - 1, 2 ** 31, 1e12, Number.MAX_SAFE_INTEGER];

const settlingBehaviour: fc.Arbitrary<Behaviour> = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(200, 202, 204).map((status): Behaviour => ({ t: 'ok', status })) },
  {
    weight: 8,
    arbitrary: fc
      .tuple(
        fc.constantFrom('network', 'timeout', 'status'),
        fc.constantFrom(null, 408, 429, 500, 503),
        fc.option(fc.constantFrom(...RETRY_AFTER), { nil: null }),
      )
      .map(([cause, status, ra]): Behaviour => ({ t: 'retry', cause, status, ra })),
  },
  { weight: 3, arbitrary: fc.constantFrom(400, 401, 403, 413, 422).map((status): Behaviour => ({ t: 'reject', status })) },
  { weight: 1, arbitrary: fc.constantFrom<Behaviour>({ t: 'undefined' }, { t: 'null' }, { t: 'string' }, { t: 'throw' }, { t: 'throwNonError' }, { t: 'rejectPromise' }, { t: 'rejectNonError' }) },
  { weight: 1, arbitrary: fc.constantFrom('', 'bogus', 'success ', 'RETRYABLE').map((kind): Behaviour => ({ t: 'wrongKind', kind })) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 5 }).map((ticks): Behaviour => ({ t: 'slow', ticks })) },
);

const hangingBehaviour: fc.Arbitrary<Behaviour> = fc.oneof(
  { weight: 5, arbitrary: settlingBehaviour },
  { weight: 2, arbitrary: fc.constant<Behaviour>({ t: 'never' }) },
);

type Step =
  | { s: 'call'; verb: 'track' | 'identify' }
  | { s: 'flush' }
  | { s: 'flushAsync' }
  | { s: 'advance'; ms: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 8, arbitrary: fc.constantFrom<Step>({ s: 'call', verb: 'track' }, { s: 'call', verb: 'track' }, { s: 'call', verb: 'identify' }) },
  { weight: 3, arbitrary: fc.constant<Step>({ s: 'flush' }) },
  { weight: 1, arbitrary: fc.constant<Step>({ s: 'flushAsync' }) },
  { weight: 1, arbitrary: fc.constantFrom(1, 1000, 100_000).map((ms): Step => ({ s: 'advance', ms })) },
);

const hostConfigArb = fc.record({
  maxInFlight: fc.constantFrom(1, 2, 4, 16),
  retryMaxAttempts: fc.integer({ min: 1, max: 5 }),
  retryBaseDelay: fc.constantFrom(0, 1, 200),
  retryMaxDelay: fc.constantFrom(200, 5000),
  maxRequestBytes: fc.constantFrom(500, 2_097_152),
  hook: fc.constantFrom('none', 'ok', 'throws', 'asyncRejects'),
  loggerThrows: fc.boolean(),
});

/** The call index an order check keys on: the smallest `n<k>` event name or `u<k>` user id in a request body. */
function orderKey(body: Buffer): number {
  const keys = [...body.toString('utf8').matchAll(/"(?:n|u)":"[nu](\d+)"/g)].map((m) => Number(m[1]));
  return keys.length === 0 ? -1 : Math.min(...keys);
}

/**
 * A request's ordering keys, read from its body as the wire rules give them: a track is keyed by
 * `u`, else `cid_std`, else the one anonymous key; an identify by `u` and `cid_std`. (The fuzz sends
 * only those two verbs.)
 */
function orderingKeys(mode: string, body: Buffer): string[] {
  let b: { u?: unknown; cid_std?: unknown };
  try {
    b = JSON.parse(body.toString('utf8')) as typeof b;
  } catch {
    return ['unparsable'];
  }
  const u = typeof b.u === 'string' && b.u !== '' ? `u:${b.u}` : undefined;
  const d = typeof b.cid_std === 'string' && b.cid_std !== '' ? `d:${b.cid_std}` : undefined;
  if (mode === 'identify_api') return [u, d].filter((k): k is string => k !== undefined);
  return [u ?? d ?? 'anonymous'];
}

interface Seen {
  /** The request's identity: its mode and the event ids it carries, so a rebuilt retry is still the same request. */
  key: string;
  /** Its ordering keys: requests that share none may be sent in any relative order once K ≥ 2. */
  keys: string[];
  order: number;
  first: Buffer;
  attempts: number;
  complete: boolean;
}

/** The ids a request body carries: `en[].id` for a track request, `id` for a state verb. */
function idsOf(parsed: unknown): string[] {
  const body = parsed as { id?: unknown; en?: { id?: unknown }[] };
  if (Array.isArray(body.en)) return body.en.map((e) => String(e.id));
  return [String(body.id)];
}

/**
 * The delivery guarantees as seen from the wire, one `attempt(req)` per transport call. A request is
 * identified by mode + ids, not by object identity: a retry sent as a new object (rebuilt, re-stamped)
 * is still compared with its first attempt, byte for byte.
 */
class AttemptWatch {
  readonly violations: string[] = [];
  readonly #seen = new Map<string, Seen>();
  readonly #maxInFlight: number;

  /** At `maxInFlight` 1 every request is ordered against every other; above it, only those sharing a key. */
  constructor(maxInFlight = 1) {
    this.#maxInFlight = maxInFlight;
  }

  #ordered(a: Seen, b: Seen): boolean {
    return this.#maxInFlight === 1 || a.keys.some((k) => b.keys.includes(k));
  }

  attempt(req: { mode: string; body: Buffer }): Seen {
    let key: string;
    try {
      key = `${req.mode}|${idsOf(JSON.parse(req.body.toString('utf8'))).join(',')}`;
    } catch {
      key = `unparsable|${req.body.toString('hex')}`;
    }
    const known = this.#seen.get(key);
    const rec: Seen = known ?? {
      key, keys: orderingKeys(req.mode, req.body), order: orderKey(req.body), first: Buffer.from(req.body), attempts: 0, complete: false,
    };
    if (known === undefined) {
      try {
        assertWireBody(req.body, false, 'attempt');
      } catch (error) {
        this.violations.push(String(error));
      }
      for (const other of this.#seen.values()) {
        if (other.order > rec.order && this.#ordered(other, rec)) {
          this.violations.push(`first-sent order inverted: ${String(rec.order)} after ${String(other.order)}`);
        }
      }
      this.#seen.set(key, rec);
    } else if (!rec.first.equals(req.body)) {
      this.violations.push(`a retry of ${key} carried different bytes`);
    }
    if (rec.complete) this.violations.push(`${key} was attempted again after it reached an outcome`);
    for (const other of this.#seen.values()) {
      if (other !== rec && other.order < rec.order && !other.complete && this.#ordered(other, rec)) {
        this.violations.push(`${key} was attempted while older ${other.key} was pending`);
      }
    }
    return rec;
  }
}

test('fuzz harness: the attempt watch catches a retry rebuilt as a new object with different bytes', () => {
  const text = (extra: string): Buffer => Buffer.from(`{"ar":{},"en":[{"n":"n1","id":"id-1"${extra}}]}`);
  const same = new AttemptWatch();
  same.attempt({ mode: 'e_named', body: text('') });
  same.attempt({ mode: 'e_named', body: text('') });
  assert.deepEqual(same.violations, [], 'a new object with the same bytes is a clean retry');
  const rebuilt = new AttemptWatch();
  rebuilt.attempt({ mode: 'e_named', body: text('') });
  rebuilt.attempt({ mode: 'e_named', body: text(',"x":1') });
  assert.equal(rebuilt.violations.length, 1);
  assert.match(rebuilt.violations[0] ?? '', /different bytes/);
  const redo = new AttemptWatch();
  redo.attempt({ mode: 'e_named', body: text('') }).complete = true;
  redo.attempt({ mode: 'e_named', body: text('') });
  assert.match(redo.violations[0] ?? '', /attempted again/);
  // Above K = 1 only requests that share a key are ordered: two anonymous tracks are, a track and another user's identify are not.
  const track = (n: number): { mode: string; body: Buffer } => ({ mode: 'e_named', body: Buffer.from(`{"ar":{},"en":[{"n":"n${String(n)}","id":"id-${String(n)}"}]}`) });
  const identify = (n: number): { mode: string; body: Buffer } => ({ mode: 'identify_api', body: Buffer.from(`{"u":"u${String(n)}","ar":{},"id":"id-${String(n)}"}`) });
  const perKey = new AttemptWatch(2);
  perKey.attempt(track(1));
  perKey.attempt(identify(2));
  assert.deepEqual(perKey.violations, [], 'another key may go while the first is unresolved');
  perKey.attempt(track(3));
  assert.match(perKey.violations.join('\n'), /while older/);
  const serial = new AttemptWatch(1);
  serial.attempt(track(1));
  serial.attempt(identify(2));
  assert.match(serial.violations[0] ?? '', /while older/, 'at K = 1 every request is ordered');
});

interface TransportRun {
  steps: Step[];
  behaviours: Behaviour[];
  config: { maxInFlight: number; retryMaxAttempts: number; retryBaseDelay: number; retryMaxDelay: number; maxRequestBytes: number; hook: string; loggerThrows: boolean };
  closes: number[];
}

/** Runs one scripted network against a real client and checks the delivery guarantees after every step. */
async function runTransport(run: TransportRun, mayHang: boolean): Promise<void> {
  resetLoose();
  const clock = fakeClock(NOW);
  const timers = fakeTimers(clock);
  const watch = new AttemptWatch(run.config.maxInFlight);
  const violations = watch.violations;
  let attempt = 0;

  const transport: Transport = (req) => {
    const rec = watch.attempt(req);
    const b = run.behaviours[attempt++] ?? { t: 'ok', status: 200 };
    count(`attempt.${b.t}`);
    const mark = (): void => {
      rec.attempts++;
    };
    const done = (outcome: unknown): Promise<AttemptOutcome> => {
      mark();
      rec.complete = true;
      return Promise.resolve(outcome as AttemptOutcome);
    };
    switch (b.t) {
      case 'ok': return done({ kind: 'success', status: b.status });
      case 'reject': return done({ kind: 'rejected', status: b.status, snippet: 'no' });
      case 'retry': {
        mark();
        rec.complete = rec.attempts >= LIFETIME_ATTEMPTS;
        return Promise.resolve({
          kind: 'retryable', cause: b.cause, snippet: 's',
          ...(b.status === null ? {} : { status: b.status }),
          ...(b.ra === null ? {} : { retryAfterMs: b.ra }),
        });
      }
      case 'undefined': return done(undefined);
      case 'null': return done(null);
      case 'string': return done('success');
      case 'wrongKind': return done({ kind: b.kind, status: 200 });
      case 'throw': mark(); rec.complete = true; throw new Error('transport threw');
      case 'throwNonError': mark(); rec.complete = true; throw 'plain string'; // eslint-disable-line @typescript-eslint/only-throw-error -- the fuzz case is a non-Error throw
      case 'rejectPromise': mark(); rec.complete = true; return Promise.reject(new Error('transport rejected'));
      case 'rejectNonError': mark(); rec.complete = true; return Promise.reject(undefined); // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors -- the fuzz case is a non-Error rejection
      case 'slow': return (async () => {
        for (let i = 0; i < b.ticks; i++) await Promise.resolve();
        return done({ kind: 'success', status: 200 });
      })();
      case 'never': return new Promise<AttemptOutcome>(() => undefined);
    }
  };

  const hostLogger: Logger = run.config.loggerThrows
    ? { warn: () => { throw new Error('logger'); }, error: () => { throw new Error('logger'); }, debug: () => { throw new Error('logger'); } }
    : quiet;
  const onFlush = {
    none: undefined,
    ok: () => undefined,
    throws: () => { throw new Error('hook'); },
    asyncRejects: () => Promise.reject(new Error('hook')),
  }[run.config.hook] as ((r: FlushResult) => void) | undefined;

  const client = createClient(
    {
      collectorUrl: 'https://c.test/', apiKey: 'abcdefghijkl', privateKey: 'k-private', logger: hostLogger,
      maxInFlight: run.config.maxInFlight,
      retryMaxAttempts: run.config.retryMaxAttempts, retryBaseDelay: run.config.retryBaseDelay, retryMaxDelay: run.config.retryMaxDelay,
      maxRequestBytes: run.config.maxRequestBytes, onFlush,
    },
    seams(clock, timers, transport),
  );

  let accepted = 0;
  let dropped = 0;
  let calls = 0;
  const everyFlush: Promise<FlushResult>[] = [];
  // flush() and close() never reject: a rejection here is a defect, recorded where the run can fail on it.
  const escaped = (error: unknown): void => {
    violations.push(`flush or close rejected: ${String(error)}`);
  };
  const check = (where: string): void => {
    assert.deepEqual(violations, [], `delivery guarantee broken ${where}`);
    // Always, flushes in flight or not: `stats()` counts a request as pending until it is sent or fails.
    assertConserved(client.stats(), accepted, dropped, where);
  };
  const track = (p: Promise<FlushResult>): Promise<FlushResult> => {
    const q = p.then((r) => { assertFlushResult(r); return r; });
    everyFlush.push(q);
    return q;
  };

  for (const [i, step] of run.steps.entries()) {
    const where = `after step ${String(i)} (${step.s})`;
    switch (step.s) {
      case 'call': {
        const k = calls++;
        const result = step.verb === 'track' ? client.track(`n${String(k)}`) : client.identify(`u${String(k)}`);
        if (result.accepted) accepted++;
        else dropped++;
        break;
      }
      case 'flush':
        // A flush has no deadline: with a transport that may never answer it can only be left running.
        if (mayHang) track(client.flush()).catch(escaped);
        else await track(client.flush());
        break;
      case 'flushAsync':
        track(client.flush()).catch(escaped);
        break;
      case 'advance':
        timers.advance(step.ms);
        break;
    }
    check(where);
  }

  // The final close (and a repeat), each with its own deadline when the transport may hang.
  for (const [i, timeoutMs] of run.closes.entries()) {
    const closing = client.close(mayHang ? { timeoutMs } : undefined);
    const state = { settled: false };
    closing.then(() => { state.settled = true; }, escaped);
    for (let spin = 0; spin < 200 && !state.settled; spin++) {
      await settleLoop();
      if (mayHang) timers.advance(Math.max(timeoutMs, 1));
    }
    assert.ok(state.settled, `close #${String(i)} did not resolve`);
    assertFlushResult(await closing);
    // Flushes left running behind a hung attempt are not quiescent; conservation is exact once nothing is in flight.
    check(`after close #${String(i)}`);
  }

  if (!mayHang) {
    const results = await Promise.all(everyFlush);
    assert.equal(results.length, everyFlush.length, 'every flush resolved');
    assertConserved(client.stats(), accepted, dropped, 'at the end');
  }
  assert.deepEqual(violations, [], 'delivery guarantees');
  const final = client.stats();
  count('end.abandonedCalls', final.abandonedCalls);
  count('end.rejectedCalls', final.rejectedCalls);
  count('end.pendingCalls', final.pendingCalls);
  count('end.bufferedCalls', final.bufferedCalls);
  count('end.retries', final.retries);
  await assertNothingLoose();
}

/** A collector that keeps failing: requests ride across many flushes and reach the lifetime budget. */
const stormBehaviour: fc.Arbitrary<Behaviour> = fc.oneof(
  { weight: 12, arbitrary: settlingBehaviour.filter((b) => b.t === 'retry') },
  { weight: 1, arbitrary: settlingBehaviour },
);
const stormStep: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Step>({ s: 'call', verb: 'track' }) },
  { weight: 6, arbitrary: fc.constant<Step>({ s: 'flush' }) },
  { weight: 1, arbitrary: fc.constant<Step>({ s: 'flushAsync' }) },
);

const runArb = (behaviour: fc.Arbitrary<Behaviour>, steps: fc.Arbitrary<Step> = stepArb): fc.Arbitrary<TransportRun> =>
  fc.record({
    steps: fc.array(steps, { minLength: 1, maxLength: 24 }),
    behaviours: fc.array(behaviour, { maxLength: 40 }),
    config: hostConfigArb,
    closes: fc.array(fc.constantFrom(0, 1, 100, 2 ** 31), { minLength: 1, maxLength: 2 }),
  });

test('fuzz: a hostile transport never breaks flush, close, order, conservation or byte-identical retries', async (t) => {
  note(t, 'transport (every attempt answers)');
  await fc.assert(fc.asyncProperty(runArb(settlingBehaviour), (run) => runTransport(run, false)), PARAMS);
});

test('fuzz: a collector that keeps failing reaches the lifetime budget without breaking a guarantee', async (t) => {
  note(t, 'transport (retry storm)');
  await fc.assert(fc.asyncProperty(runArb(stormBehaviour, stormStep), (run) => runTransport(run, false)), PARAMS);
});

test('fuzz: a transport that never answers is cut by close({ timeoutMs }) on fake timers', async (t) => {
  note(t, 'transport (attempts may never settle)');
  await fc.assert(fc.asyncProperty(runArb(hangingBehaviour), (run) => runTransport(run, true)), PARAMS);
});
