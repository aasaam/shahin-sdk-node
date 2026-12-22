import './support/trap';

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { createClient } from '../src/client';
import type { Shahin } from '../src/client';
import { DEFAULTS } from '../src/config';
import type { CallResult, Envelope, FlushResult, ProfileOptions, Stats, TraitOps, TrackOptions } from '../src/types';
import { answerOf, fakeClock, heldSleep, HeldTransport, quiet, randomCursor } from './support/fakes';
import type { FakeClock } from './support/fakes';
import { assertRequestsEqual, loadFixtures } from './support/fixtures';
import type { Call, Fixture, Given } from './support/fixtures';
import { testdataDir } from './support/paths';

const silentLogger = { warn: () => undefined, error: () => undefined };

const backend = loadFixtures(join(testdataDir, 'fixtures', 'backend'));
const delivery = loadFixtures(join(testdataDir, 'fixtures', 'backend-delivery'));

/** Spec README "Concurrent delivery fixtures": K = given.delivery.maxInFlight, absent means 1. */
function maxInFlightOf(fx: Fixture): number {
  return fx.given.delivery?.maxInFlight ?? 1;
}

// The suite is only a gate if it ran something: an empty directory must not pass.
test('the backend and backend-delivery fixtures are loaded (vacuous-pass guard)', () => {
  assert.ok(backend.length >= 27, `loaded ${String(backend.length)} backend fixtures, want at least 27`);
  assert.ok(delivery.length >= 5, `loaded ${String(delivery.length)} backend-delivery fixtures, want at least 5`);
  const concurrent = delivery.filter((fx) => fx.name.startsWith('backend-delivery/concurren'));
  assert.ok(concurrent.length >= 14, `${String(concurrent.length)} concurrent delivery fixtures, want at least 14`);
  assert.ok(concurrent.some((fx) => maxInFlightOf(fx) >= 2), 'the concurrent fixtures include maxInFlight >= 2');
  for (const fx of delivery) {
    assert.ok(fx.name.startsWith('backend-delivery/'), `${fx.name} is in backend-delivery/`);
    assert.ok(fx.given.delivery !== undefined && fx.expect.flushes !== undefined, `${fx.name} has given.delivery and expect.flushes`);
  }
});

/** given.identity + given.client: the envelope every call carries unless its options override it. */
function envelopeOf(given: Given): Envelope {
  const e: Envelope = {};
  if (given.identity?.deviceId !== undefined) e.deviceId = given.identity.deviceId;
  if (given.identity?.userId !== undefined) e.userId = given.identity.userId;
  if (given.client?.ip !== undefined) e.clientIp = given.client.ip;
  if (given.client?.userAgent !== undefined) e.clientUserAgent = given.client.userAgent;
  return e;
}

interface Args {
  name: string;
  props?: Record<string, unknown>;
  options?: TrackOptions;
  userId: string;
  traits?: Record<string, unknown>;
  ops?: TraitOps;
  type: string;
  id: string;
  ms: number;
}

/** What the verbs returned: accepted calls and calls dropped at call time (conservation). */
interface Tally {
  accepted: number;
  callTimeDrops: number;
}

/**
 * One fixture call. A `flush` is issued, not awaited: its promise goes to
 * `flushes` in issue order, which is depth-first (a `during` flush is issued
 * inside the attempt of the flush that encloses it). The caller awaits them.
 */
function runCall(client: Shahin, call: Call, envelope: Envelope, clock: FakeClock, flushes: Promise<FlushResult>[], tally: Tally): void {
  // Fixture args are schema-validated JSON; each verb reads the keys the schema gives it.
  const a = (call.args ?? {}) as unknown as Args;
  const profile: ProfileOptions = a.ops === undefined ? envelope : { ...envelope, ops: a.ops };
  const note = (r: CallResult): void => {
    if (r.accepted) tally.accepted++;
    else tally.callTimeDrops++;
  };
  switch (call.verb) {
    case 'track':
      note(client.track(a.name, a.props, { ...envelope, ...a.options }));
      return;
    case 'identify':
      note(client.identify(a.userId, a.traits, { ...profile, ...(a.options ?? {}) }));
      return;
    case 'groupIdentify':
      note(client.groupIdentify(a.type, a.id, a.traits, profile));
      return;
    case 'groupLink':
      note(client.groupLink(a.userId, a.type, a.id, envelope));
      return;
    case 'groupUnlink':
      note(client.groupUnlink(a.userId, a.type, a.id, envelope));
      return;
    case 'deleteUserProfile':
      note(client.deleteUserProfile(a.userId, envelope));
      return;
    case 'deleteGroupProfile':
      note(client.deleteGroupProfile(a.type, a.id, envelope));
      return;
    case 'flush':
      flushes.push(client.flush());
      return;
    case 'advance':
      clock.advance(a.ms);
      return;
    default:
      assert.fail(`unknown fixture verb ${call.verb}`);
  }
}

/**
 * Every accepted call is sent, rejected, abandoned, dropped at flush time,
 * pending or buffered. A call dropped at call time was never accepted.
 */
function assertConserved(stats: Stats, tally: Tally): void {
  const allDrops = Object.values(stats.droppedCalls).reduce<number>((sum, n) => sum + n, 0);
  const accounted =
    stats.sentCalls + stats.rejectedCalls + stats.abandonedCalls + (allDrops - tally.callTimeDrops) + stats.pendingCalls + stats.bufferedCalls;
  assert.equal(accounted, tally.accepted, `conservation: ${JSON.stringify(stats)} vs ${String(tally.accepted)} accepted`);
}

/**
 * Runs one fixture (spec/README.md "Backend delivery fixtures", "Concurrent
 * delivery fixtures"). K is the fixture's `given.delivery.maxInFlight`, 1 when
 * absent, never the SDK's own default. `given.delivery` pins retryMaxAttempts and
 * the cap; the lifetime budget stays at its normative 10. Fixture mode: backoff
 * is 0 (`jitter: () => 0`), and both the network and every wait are held by the
 * runner, so the SDK schedules no macrotask and one event-loop turn reaches a
 * quiescent point. At each quiescent point the runner does exactly one thing:
 * deliver one response (checking `expect.inFlight`, picking by `settleOrder` or
 * else the oldest in flight, making that attempt's `during` calls first), or
 * else end the earliest wait by moving the clock to its deadline. Responses
 * always come before waits. Every issued flush resolves before the next
 * top-level call, and after each call the conservation law must hold.
 */
async function runFixture(fx: Fixture): Promise<void> {
  const clock = fakeClock(fx.given.now);
  const rnd = randomCursor(fx.given.random);
  const responses = fx.given.responses ?? [];
  const net = new HeldTransport();
  const waits = heldSleep(clock);
  const knobs = fx.given.delivery;
  const k = maxInFlightOf(fx);
  const client = createClient(
    {
      collectorUrl: fx.given.collectorUrl,
      apiKey: fx.given.apiKey,
      privateKey: fx.given.privateKey ?? 'unused',
      logger: silentLogger, // drops and delivery failures are expected; keep the test output clean
      maxInFlight: k,
      ...(fx.given.maxRequestBytes === undefined ? {} : { maxRequestBytes: fx.given.maxRequestBytes }),
      ...(knobs === undefined
        ? {}
        : {
            retryMaxAttempts: knobs.retryMaxAttempts,
            retryMaxDelay: knobs.retryMaxDelayMs,
            // The cap may not sit below the base; a cap of 0 is legal, so the base follows it down.
            retryBaseDelay: Math.min(DEFAULTS.retryBaseDelay, knobs.retryMaxDelayMs),
          }),
    },
    {
      clock: clock.now,
      random: rnd.random,
      transport: net.send,
      jitter: () => 0,
      sleep: waits.sleep,
      autoFlush: false,
      ...(fx.given.ingestKey === undefined ? {} : { ingestKey: fx.given.ingestKey }),
    },
  );
  const envelope = envelopeOf(fx.given);
  const flushes: Promise<FlushResult>[] = [];
  const tally: Tally = { accepted: 0, callTimeDrops: 0 };
  let resolved = 0;
  const issue = (call: Call): void => {
    const before = flushes.length;
    runCall(client, call, envelope, clock, flushes, tally);
    for (const f of flushes.slice(before)) {
      f.then(
        () => {
          resolved++;
        },
        () => undefined,
      );
    }
  };
  const inFlightSeen: number[] = [];
  const settleOrder = knobs?.settleOrder;
  /** Drives the SDK, one action per quiescent point, until every issued flush has resolved. */
  const drive = async (): Promise<void> => {
    for (;;) {
      await quiet();
      if (net.inFlight.length > 0) {
        inFlightSeen.push(net.inFlight.length);
        const pick = settleOrder?.[inFlightSeen.length - 1] ?? Math.min(...net.inFlight.map((a) => a.k));
        assert.ok(net.inFlight.some((a) => a.k === pick), `attempt ${String(pick)} must be in flight to be settled (in flight: ${net.inFlight.map((a) => a.k).join(',')})`);
        for (const call of responses[pick]?.during ?? []) issue(call);
        net.answer(pick, answerOf(responses[pick], clock.now()));
      } else if (waits.waits.length > 0) {
        waits.endEarliest();
      } else {
        assert.equal(resolved, flushes.length, 'the SDK is idle, yet a flush has not resolved');
        return;
      }
    }
  };
  for (const call of fx.calls) {
    issue(call);
    await drive();
    assertConserved(client.stats(), tally);
  }
  const results = await Promise.all(flushes);
  assertRequestsEqual(net.requests, fx.expect.requests);
  rnd.assertConsumed();
  if (k >= 2 || fx.expect.inFlight !== undefined) {
    assert.deepEqual(inFlightSeen, fx.expect.inFlight, 'attempts in flight at each delivered response (expect.inFlight)');
  } else {
    assert.ok(inFlightSeen.every((n) => n === 1), 'at K = 1 one attempt is in flight at a time');
  }
  const want = fx.expect.flushes;
  if (want !== undefined) {
    assert.equal(results.length, want.length, `expect.flushes has ${String(want.length)} entries for ${String(results.length)} flush calls`);
    const got = results.map(({ sent, rejected, abandoned, pending }) => ({ sent, rejected, abandoned, pending }));
    assert.deepStrictEqual(got, want, 'flush results (wire.md §9 Outcomes), in issue order');
  }
}

for (const fx of [...backend, ...delivery]) {
  test(fx.name, () => runFixture(fx));
}
