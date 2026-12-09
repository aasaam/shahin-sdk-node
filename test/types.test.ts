import './support/trap';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Shahin } from '../src/client';
import { DEFAULTS } from '../src/config';
import type { ShahinOptions } from '../src/config';
import { ShahinDropError } from '../src/errors';
import type { DropCode } from '../src/errors';
import type { WireRequest } from '../src/batch';
import type { AttemptOutcome, CallResult, CloseOptions, Envelope, FlushOptions, FlushResult, ProfileOptions, RequestFailure, Stats, TraitOps, TrackOptions, Transport } from '../src/types';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the standard type-equality check
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** `true satisfies Equal<A, B>` compiles only when A and B are the same type. */
function assertType(proof: true): void {
  assert.equal(proof, true);
}

test('FlushResult has exactly the documented keys', () => {
  assertType(true satisfies Equal<keyof FlushResult, 'sent' | 'rejected' | 'abandoned' | 'dropped' | 'pending' | 'buffered' | 'failures'>);
  assertType(true satisfies Equal<FlushResult['failures'], readonly RequestFailure[]>);
});

test('FlushResult, RequestFailure and Stats are read-only', () => {
  const failure: RequestFailure = { mode: 'e_named', class: 'rejected', attempts: 1, calls: 1, snippet: '' };
  const result: FlushResult = { sent: 0, rejected: 0, abandoned: 0, dropped: 0, pending: 0, buffered: 0, failures: [failure] };
  // @ts-expect-error sent is readonly
  result.sent = 1;
  // @ts-expect-error failures is readonly
  result.failures = [];
  // @ts-expect-error a failure's fields are readonly
  failure.attempts = 2;
  const stats = { sentCalls: 0, droppedCalls: {} } as Stats;
  // @ts-expect-error a Stats field is readonly
  stats.sentCalls = 1;
  // @ts-expect-error droppedCalls is readonly too
  stats.droppedCalls.closed = 1;
  assert.equal(stats.sentCalls, 1);
});

test('DEFAULTS is typed as plain numbers, read-only', () => {
  assertType(true satisfies Equal<typeof DEFAULTS.flushAt, number>);
  assertType(true satisfies Equal<keyof typeof DEFAULTS, 'flushInterval' | 'flushAt' | 'maxBufferedCalls' | 'maxRequestBytes' | 'retryMaxAttempts' | 'retryBaseDelay' | 'retryMaxDelay' | 'requestTimeout' | 'maxInFlight'>);
  const d = { ...DEFAULTS };
  d.flushAt = 50;
  assert.throws(() => {
    // @ts-expect-error DEFAULTS is read-only, and frozen
    DEFAULTS.flushAt = 1;
  }, TypeError);
  assert.equal(d.flushAt, 50);
});

test('the verbs whose first argument is the user, and deleteGroupProfile, take options without userId', () => {
  type NoUser = Omit<Envelope, 'userId'> | undefined;
  assertType(true satisfies Equal<Parameters<Shahin['groupLink']>[3], NoUser>);
  assertType(true satisfies Equal<Parameters<Shahin['groupUnlink']>[3], NoUser>);
  assertType(true satisfies Equal<Parameters<Shahin['deleteUserProfile']>[1], NoUser>);
  assertType(true satisfies Equal<Parameters<Shahin['deleteGroupProfile']>[2], NoUser>);
  assertType(true satisfies Equal<Parameters<Shahin['identify']>[2], Omit<ProfileOptions, 'userId'> | undefined>);
  // groupIdentify names a group, so a userId in its options says who did it.
  assertType(true satisfies Equal<Parameters<Shahin['groupIdentify']>[3], ProfileOptions | undefined>);
  const client = new Shahin({ collectorUrl: 'https://c.test/', apiKey: '000000000000', privateKey: 'k', disabled: true });
  const envelope: Envelope = { userId: 'u-1', clientIp: '203.0.113.7' };
  // A spread envelope still compiles: its userId is ignored, as it always was.
  assert.equal(client.identify('u-42', { plan: 'pro' }, { ...envelope, ops: { add: { orders: 1 } } }).accepted, true);
  assert.equal(client.groupLink('u-42', 'company', 'acme', envelope).accepted, true);
  // @ts-expect-error a literal userId in identify's options is refused by the type
  client.identify('u-42', {}, { userId: 'other' });
  // @ts-expect-error and in deleteUserProfile's
  client.deleteUserProfile('u-42', { userId: 'other' });
});

test('optional input fields accept null and undefined explicitly (exactOptionalPropertyTypes)', () => {
  const env: TrackOptions = { deviceId: null, userId: undefined, clientIp: null, clientUserAgent: undefined, groups: null, eventId: undefined, time: null };
  const profile: ProfileOptions = { deviceId: null, ops: null };
  const ops: TraitOps = { setOnce: null, add: undefined, append: null, union: undefined, remove: null, unset: null };
  const opts: ShahinOptions = {
    collectorUrl: 'https://c.test/',
    apiKey: '000000000000',
    privateKey: 'k',
    agent: null,
    logger: undefined,
    onFlush: null,
    disabled: undefined,
    flushInterval: null,
    flushAt: undefined,
    maxBufferedCalls: null,
    maxRequestBytes: undefined,
    retryMaxAttempts: null,
    retryBaseDelay: undefined,
    retryMaxDelay: null,
    requestTimeout: undefined,
  };
  assert.deepEqual([env.deviceId, profile.ops, ops.unset, opts.agent], [null, null, null, null]);
});

test('RequestFailure and Stats have the documented shapes', () => {
  assertType(true satisfies Equal<keyof RequestFailure, 'mode' | 'status' | 'class' | 'cause' | 'attempts' | 'calls' | 'snippet'>);
  assertType(true satisfies Equal<RequestFailure['class'], 'rejected' | 'abandoned'>);
  assertType(true satisfies Equal<RequestFailure['cause'], 'network' | 'timeout' | 'status' | undefined>);
  assertType(
    true satisfies Equal<
      keyof Stats,
      'sentCalls' | 'rejectedCalls' | 'abandonedCalls' | 'droppedCalls' | 'bufferedCalls' | 'pendingCalls' | 'pendingRequests' | 'retries'
    >,
  );
  assertType(true satisfies Equal<Stats['droppedCalls'], Readonly<Partial<Record<DropCode, number>>>>);
});

test('FlushOptions and CloseOptions: timeoutMs and signal, each optional and nullable', () => {
  assertType(true satisfies Equal<CloseOptions, FlushOptions>);
  assertType(true satisfies Equal<keyof FlushOptions, 'timeoutMs' | 'signal'>);
  const none: CloseOptions = { timeoutMs: null, signal: undefined };
  const both: CloseOptions = { timeoutMs: 5000, signal: new AbortController().signal };
  assert.deepEqual([none.timeoutMs, both.timeoutMs], [null, 5000]);
});

test('options carry the envelope', () => {
  assertType(true satisfies Equal<keyof TrackOptions, 'deviceId' | 'userId' | 'clientIp' | 'clientUserAgent' | 'groups' | 'eventId' | 'time'>);
  assertType(true satisfies Equal<keyof ProfileOptions, 'deviceId' | 'userId' | 'clientIp' | 'clientUserAgent' | 'ops'>);
  assertType(true satisfies Equal<TrackOptions['time'], number | Date | null | undefined>);
});

function codeOf(r: CallResult): DropCode | null {
  if (r.accepted) {
    // @ts-expect-error an accepted result has no error
    assert.equal(r.error, undefined);
    return null;
  }
  return r.error.code;
}

test('CallResult narrows on accepted', () => {
  assert.equal(codeOf({ accepted: true }), null);
  assert.equal(codeOf({ accepted: false, error: new ShahinDropError('closed', 'track', 'client is closed') }), 'closed');
});

test('Transport takes a built request and a signal and resolves an AttemptOutcome', () => {
  assertType(true satisfies Equal<Transport, (req: WireRequest, signal: AbortSignal) => Promise<AttemptOutcome>>);
  assertType(true satisfies Equal<AttemptOutcome['kind'], 'success' | 'retryable' | 'rejected'>);
  assertType(true satisfies Equal<Extract<AttemptOutcome, { kind: 'retryable' }>['cause'], 'network' | 'timeout' | 'status'>);
});
