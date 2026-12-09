import './support/trap';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { buildRequests, verbOf } from '../src/batch';
import type { BufferedCall, BuildContext, CallEnvelope, TrackCall } from '../src/batch';
import { encodeWire } from '../src/encode';
import { testdataDir } from './support/paths';

const API_KEY = '000000000000';
const KEY = '000000000000111111111111';
const NOW = 1790000000000;
const DEVICE = 'MTc4OTk5OTkwNDoxNzg5OTk5OTU0OmE5YjhjN2Q2ZTVmNGczaDI=';
const FULL_ENV: CallEnvelope = { deviceId: DEVICE, clientIp: '9.9.9.9', clientUserAgent: 'Mozilla/5.0 conformance' };

function ctx(over: Partial<BuildContext> = {}): BuildContext {
  return {
    collectorUrl: new URL('https://collector.test/'),
    apiKey: API_KEY,
    signingKey: KEY,
    nowMs: NOW,
    maxRequestBytes: 2097152,
    ...over,
  };
}

function json(v: unknown): string {
  const r = encodeWire(v);
  assert.ok(r.ok);
  return r.json;
}

function track(n: string, pr: unknown, id: string, sq: number, env: CallEnvelope = FULL_ENV, extra: Partial<TrackCall> = {}): TrackCall {
  return { kind: 'track', n, prJson: json(pr), id, sq, ts: NOW, env, ...extra };
}

function fixture(name: string): { given: { maxRequestBytes?: number }; expect: { requests: { url: { query: Record<string, string> }; body: Record<string, unknown> }[] } } {
  return JSON.parse(readFileSync(join(testdataDir, 'fixtures', 'backend', `${name}.json`), 'utf8')) as ReturnType<typeof fixture>;
}

function parsed(body: Buffer): unknown {
  return JSON.parse(body.toString('utf8'));
}

function expectBodies(name: string, calls: BufferedCall[], over: Partial<BuildContext> = {}): void {
  const fx = fixture(name);
  const { requests, dropped } = buildRequests(calls, ctx(over));
  assert.equal(dropped.length, 0);
  assert.equal(requests.length, fx.expect.requests.length);
  requests.forEach((r, i) => {
    const want = fx.expect.requests[i];
    assert.ok(want);
    assert.deepEqual(parsed(r.body), want.body, `${name} body ${String(i)}`);
    const q = new URL(r.url).searchParams;
    assert.deepEqual(Object.fromEntries(q), want.url.query);
  });
}

function at<T>(arr: readonly T[], i: number): T {
  const v = arr[i];
  assert.ok(v !== undefined);
  return v;
}

const ID = (n: number): string => `01a0c450-6c00-7000-8000-${n.toString(16).padStart(12, '0')}`;

describe('fixture bodies, hand-built calls', () => {
  test('track-minimal', () => {
    expectBodies('track-minimal', [
      track('signup_started', {}, '01a0c450-6c00-7b0b-ae33-47ffbfd3fdaa', 1, { clientIp: '9.9.9.9', clientUserAgent: 'Mozilla/5.0 conformance' }),
    ]);
  });

  test('track-two-events-one-request', () => {
    const a = track('cart_viewed', { items: 2 }, '01a0c450-6c00-7f0f-aa3f-739846805def', 1);
    const b = { ...track('checkout_started', { items: 2 }, '01a0c450-6c05-7d6b-acac-808a19ff35e0', 2), ts: NOW + 5 };
    expectBodies('track-two-events-one-request', [a, b]);
  });

  test('track-device-and-user, track-groups', () => {
    expectBodies('track-device-and-user', [
      track('plan_upgraded', { plan: 'pro' }, '01a0c450-6c00-7d0d-a839-69bb1f3677d4', 1, {
        ...FULL_ENV,
        deviceId: 'MTc4OTk5OTkwMjoxNzg5OTk5OTUyOnAwejR3Nnk4cjF0M3U1djc=',
        userId: 'user-42',
      }),
    ]);
    expectBodies('track-groups', [
      track('seat_added', { seats: 5 }, '01a0c450-6c00-7e0e-af70-a2485c32789b', 1, {
        ...FULL_ENV,
        deviceId: 'MTc4OTk5OTkwMzoxNzg5OTk5OTUzOmgyajRsNm44cTBzMWQzZjU=',
        userId: 'user-7',
        groups: { company: 'acme', plan: 'enterprise' },
      }),
    ]);
  });

  test('track-value-currency lifts v and cur', () => {
    const env = { ...FULL_ENV, deviceId: 'MTc4OTk5OTkwMToxNzg5OTk5OTUxOmszbTl4MnFhN2I1bjFjOGQ=' };
    expectBodies('track-value-currency', [
      track('purchase', { sku: 'a1' }, '01a0c450-6c00-7c0c-ad76-b86b058452a0', 1, env, { v: 249000, cur: 'IRT' }),
      track('refund_requested', { sku: 'a1' }, '01a0c450-6c00-7c61-af26-4bc5ae089162', 2, env, { cur: 'irt' }),
    ]);
  });

  test('track-split-on-changed-envelope', () => {
    const e1 = { ...FULL_ENV, deviceId: 'MTc4OTk5OTkwNToxNzg5OTk5OTU1Om0xbjJiM3Y0YzV4Nno3bDg=', userId: 'user-1' };
    const e2 = { ...FULL_ENV, deviceId: 'MTc4OTk5OTkwNjoxNzg5OTk5OTU2OnE3dzhlOXIwdDF5MnUzaTQ=', userId: 'user-2' };
    const e3 = { ...FULL_ENV, deviceId: 'MTc4OTk5OTkwNzoxNzg5OTk5OTU3Om81cDZhN3M4ZDlmMGcxaDI=' };
    expectBodies('track-split-on-changed-envelope', [
      track('page_opened', {}, '01a0c450-6c00-7153-94da-650486b33024', 1, e1),
      track('page_opened', {}, '01a0c450-6c00-7371-a9a3-72289861c53d', 2, e2),
      track('page_opened', {}, '01a0c450-6c00-7d44-bb3f-e2bbb952c696', 3, e3),
    ]);
  });

  test('identify-between-tracks', () => {
    expectBodies('identify-between-tracks', [
      track('cart_viewed', { items: 2 }, '01a0c450-6c00-7f0f-aa3f-739846805def', 1),
      { kind: 'identify', id: '01a0c450-6c00-762b-a1e2-3b504323db28', ts: NOW, u: 'u-1', env: FULL_ENV },
      track('checkout_started', { items: 2 }, '01a0c450-6c00-7d6b-acac-808a19ff35e0', 2),
    ]);
  });

  test('identify-ops (tr and op spliced verbatim)', () => {
    const fx = fixture('identify-ops');
    const body = fx.expect.requests[0]?.body ?? {};
    expectBodies('identify-ops', [
      {
        kind: 'identify',
        id: '01a0c450-6c00-71c9-8a09-823df00558a3',
        ts: NOW,
        u: 'user-42',
        trJson: json(body['tr']),
        opJson: json(body['op']),
        env: FULL_ENV,
      },
    ]);
  });

  test('group-identify, group-link, group-unlink, delete verbs', () => {
    const g5 = 'MTc4OTk5OTkwNToxNzg5OTk5OTU1Om0xbjJiM3Y0YzV4Nno3bDg=';
    expectBodies('group-identify', [
      {
        kind: 'group_identify',
        id: '01a0c450-6c00-7b08-a206-fd5776cb277e',
        ts: NOW,
        g: { company: 'acme' },
        trJson: json({ seats: 5 }),
        env: { ...FULL_ENV, deviceId: g5 },
      },
    ]);
    const link = fixture('group-link').expect.requests[0]?.body ?? {};
    expectBodies('group-link', [
      {
        kind: 'group_link',
        id: '01a0c450-6c00-7fac-8e6f-ba7a02aa35f7',
        ts: NOW,
        u: 'user-42',
        g: { company: 'acme' },
        env: { ...FULL_ENV, deviceId: link['cid_std'] as string },
      },
    ]);
    const unlink = fixture('group-unlink').expect.requests[0]?.body ?? {};
    const ub = unlink as { id: string; u: string; g: Record<string, string>; cid_std: string };
    expectBodies('group-unlink', [
      { kind: 'group_unlink', id: ub.id, ts: NOW, u: ub.u, g: ub.g, env: { ...FULL_ENV, deviceId: ub.cid_std } },
    ]);
    expectBodies('delete-user-profile', [
      {
        kind: 'user_delete',
        id: '01a0c450-6c00-75fa-8140-201008040201',
        ts: NOW,
        u: 'user-42',
        env: FULL_ENV,
      },
    ]);
    expectBodies('delete-group-profile', [
      {
        kind: 'group_delete',
        id: '01a0c450-6c00-7364-a566-6768696a6b6c',
        ts: NOW,
        g: { company: 'acme' },
        env: { ...FULL_ENV, deviceId: g5 },
      },
    ]);
  });

  test('a state verb never reads u or groups from the envelope', () => {
    const { requests } = buildRequests(
      [{ kind: 'user_delete', id: ID(1), ts: NOW, u: 'x', env: { ...FULL_ENV, userId: 'other', groups: { a: 'b' } } },
       { kind: 'group_delete', id: ID(2), ts: NOW, g: { a: 'b' }, env: { ...FULL_ENV, userId: 'other' } }],
      ctx(),
    );
    const bodies = requests.map((r) => parsed(r.body) as Record<string, unknown>);
    const a = at(bodies, 0);
    const b = at(bodies, 1);
    assert.equal(a['u'], 'x');
    assert.ok(!('g' in a));
    assert.ok(!('u' in b));
  });
});

describe('batching (wire.md 8)', () => {
  function ticks(n: number, env: CallEnvelope = FULL_ENV): TrackCall[] {
    return Array.from({ length: n }, (_, i) => track('tick', { i }, ID(i), i + 1, env));
  }

  test('101 events: 100 then 1, order and sq preserved', () => {
    const { requests } = buildRequests(ticks(101), ctx());
    assert.deepEqual(requests.map((r) => r.callCount), [100, 1]);
    const last = parsed(requests[1]?.body ?? Buffer.alloc(0)) as { en: { sq: number }[] };
    assert.equal(last.en[0]?.sq, 101);
    expectBodies('track-101-events-two-requests', ticks(101, { ...FULL_ENV, deviceId: 'MTc4OTk5OTkwMjoxNzg5OTk5OTUyOnAwejR3Nnk4cjF0M3U1djc=' }).map((c, i) => ({
      ...c,
      id: (fixture('track-101-events-two-requests').expect.requests[i < 100 ? 0 : 1]?.body['en'] as { id: string }[])[i < 100 ? i : 0]?.id ?? '',
    })));
  });

  test('byte cap: exactly maxRequestBytes joins, one byte over splits', () => {
    const calls = ticks(2);
    const whole = buildRequests(calls, ctx()).requests;
    assert.equal(whole.length, 1);
    const len = whole[0]?.body.length ?? 0;
    const exact = buildRequests(calls, ctx({ maxRequestBytes: len }));
    assert.equal(exact.requests.length, 1);
    assert.equal(exact.requests[0]?.body.length, len);
    const over = buildRequests(calls, ctx({ maxRequestBytes: len - 1 }));
    assert.deepEqual(over.requests.map((r) => r.callCount), [1, 1]);
    assert.equal(over.dropped.length, 0);
  });

  test('track-split-on-request-bytes fixture', () => {
    const fx = fixture('track-split-on-request-bytes');
    const events = fx.expect.requests.flatMap((r) => r.body['en'] as { n: string; pr: unknown; id: string; sq: number; ts: number }[]);
    const calls = events.map((e) => track(e.n, e.pr, e.id, e.sq));
    const { requests } = buildRequests(calls, ctx({ maxRequestBytes: fx.given.maxRequestBytes ?? 0 }));
    assert.equal(requests.length, fx.expect.requests.length);
    requests.forEach((r, i) => {
      assert.deepEqual(parsed(r.body), fx.expect.requests[i]?.body);
      assert.ok(r.body.length <= (fx.given.maxRequestBytes ?? 0));
    });
  });

  test('cap counts <, >, & and U+2028 as sent, never as the collector measure', () => {
    const c = track('t', { text: '<>& é' }, ID(1), 1);
    const r = at(buildRequests([c], ctx()).requests, 0);
    const text = r.body.toString('utf8');
    assert.ok(text.includes('"text":"<>&\\u2028é"'));
    assert.equal(r.body.length, Buffer.byteLength(text, 'utf8'));
    const len = r.body.length;
    assert.equal(buildRequests([c], ctx({ maxRequestBytes: len })).requests.length, 1);
    assert.equal(buildRequests([c], ctx({ maxRequestBytes: len - 1 })).dropped.length, 1);
  });

  test('an oversized call is dropped, neighbours survive, a later track rejoins the open request', () => {
    const small = ticks(2);
    const big = track('big', { text: 'x'.repeat(2000) }, ID(50), 50);
    const first = small[0];
    const second = small[1];
    assert.ok(first && second);
    const alone = buildRequests([first], ctx()).requests[0]?.body.length ?? 0;
    const both = buildRequests([first, second], ctx()).requests[0]?.body.length ?? 0;
    const { requests, dropped } = buildRequests([first, big, second], ctx({ maxRequestBytes: both }));
    assert.ok(alone < both);
    assert.equal(dropped.length, 1);
    assert.deepEqual(dropped, [{ call: big, code: 'too_large' }]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.callCount, 2);
  });

  test('a track whose envelope alone exceeds maxRequestBytes is dropped as too_large', () => {
    const call = track('t', {}, ID(1), 1);
    const { requests, dropped } = buildRequests([call], ctx({ maxRequestBytes: 100 }));
    assert.equal(requests.length, 0);
    assert.deepEqual(dropped, [{ call, code: 'too_large' }]);
  });

  test('an oversized state verb is dropped and its neighbours survive', () => {
    const bigTraits = json({ t: 'x'.repeat(3000) });
    const calls: BufferedCall[] = [
      track('a', {}, ID(1), 1),
      { kind: 'identify', id: ID(2), ts: NOW, u: 'u', trJson: bigTraits, env: FULL_ENV },
      track('b', {}, ID(3), 2),
    ];
    const { requests, dropped } = buildRequests(calls, ctx({ maxRequestBytes: 1000 }));
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]?.call.kind, 'identify');
    assert.deepEqual(requests.map((r) => r.mode), ['e_named', 'e_named']);
  });

  test('an envelope change splits', () => {
    const a = track('a', {}, ID(1), 1);
    const b = track('b', {}, ID(2), 2, { ...FULL_ENV, clientIp: '8.8.8.8' });
    const c = track('c', {}, ID(3), 3, { ...FULL_ENV, groups: { team: 'x' } });
    assert.equal(buildRequests([a, b, c], ctx()).requests.length, 3);
    assert.equal(buildRequests([a, track('a2', {}, ID(4), 2)], ctx()).requests.length, 1);
  });

  test('an identify between equal-envelope tracks splits them', () => {
    const calls: BufferedCall[] = [
      track('a', {}, ID(1), 1),
      { kind: 'identify', id: ID(2), ts: NOW, u: 'u', env: FULL_ENV },
      track('b', {}, ID(3), 2),
    ];
    assert.deepEqual(buildRequests(calls, ctx()).requests.map((r) => r.mode), ['e_named', 'identify_api', 'e_named']);
  });
});

describe('request shape', () => {
  test('mode and query for every kind', () => {
    const base = { id: ID(1), ts: NOW, env: FULL_ENV };
    const calls: BufferedCall[] = [
      track('a', {}, ID(9), 1),
      { kind: 'identify', ...base, u: 'u' },
      { kind: 'group_identify', ...base, g: { a: 'b' } },
      { kind: 'group_link', ...base, u: 'u', g: { a: 'b' } },
      { kind: 'group_unlink', ...base, u: 'u', g: { a: 'b' } },
      { kind: 'user_delete', ...base, u: 'u' },
      { kind: 'group_delete', ...base, g: { a: 'b' } },
    ];
    const { requests } = buildRequests(calls, ctx());
    assert.deepEqual(requests.map((r) => r.mode), ['e_named', 'identify_api', 'group_identify_api', 'group_link', 'group_unlink', 'user_delete', 'group_delete']);
    for (const r of requests) {
      const q = new URL(r.url).searchParams;
      assert.deepEqual([...q.keys()], r.mode === 'e_named' ? ['i', 'm', 'wv'] : ['i', 'm']);
      assert.equal(q.get('i'), API_KEY);
      assert.equal(q.get('m'), r.mode);
      assert.equal(r.callCount, 1);
      assert.ok(Object.isFrozen(r));
    }
    assert.equal(new URL(requests[0]?.url ?? '').searchParams.get('wv'), '1');
  });

  test('a path prefix is kept', () => {
    const { requests } = buildRequests([track('a', {}, ID(1), 1)], ctx({ collectorUrl: new URL('https://x.example/shahin/') }));
    const u = new URL(requests[0]?.url ?? '');
    assert.equal(u.origin + u.pathname, 'https://x.example/shahin/');
    assert.equal(u.search, `?i=${API_KEY}&m=e_named&wv=1`);
  });

  test('c_ip and c_ua are absent when not given, present when given', () => {
    const bare = buildRequests([track('a', {}, ID(1), 1, {})], ctx()).requests[0];
    assert.deepEqual((parsed(bare?.body ?? Buffer.alloc(0)) as { ar: unknown }).ar, { i_p: KEY, c_t: 1790000000 });
    const empty = buildRequests([track('a', {}, ID(1), 1, { clientIp: '', clientUserAgent: '' })], ctx()).requests[0];
    assert.ok(!(empty?.body.toString('utf8') ?? '').includes('c_ip'));
    const full = buildRequests([track('a', {}, ID(1), 1)], ctx()).requests[0];
    assert.deepEqual((parsed(full?.body ?? Buffer.alloc(0)) as { ar: unknown }).ar, {
      i_p: KEY,
      c_ip: '9.9.9.9',
      c_ua: 'Mozilla/5.0 conformance',
      c_t: 1790000000,
    });
  });

  test('c_t is epoch seconds, floored, read once per build', () => {
    const calls: BufferedCall[] = [track('a', {}, ID(1), 1), { kind: 'user_delete', id: ID(2), ts: NOW, u: 'u', env: FULL_ENV }];
    const { requests } = buildRequests(calls, ctx({ nowMs: 1790000000999 }));
    for (const r of requests) assert.equal((parsed(r.body) as { ar: { c_t: number } }).ar.c_t, 1790000000);
  });

  test('two builds of the same calls are byte-identical', () => {
    const calls: BufferedCall[] = [
      track('a', { k: 'é<' }, ID(1), 1),
      { kind: 'identify', id: ID(2), ts: NOW, u: 'u', trJson: json({ a: 1 }), env: FULL_ENV },
    ];
    const one = buildRequests(calls, ctx());
    const two = buildRequests(calls, ctx());
    one.requests.forEach((r, i) => {
      assert.ok(r.body.equals(two.requests[i]?.body ?? Buffer.alloc(0)));
      assert.equal(r.url, two.requests[i]?.url);
    });
  });

  test('prJson is spliced verbatim, never decoded: key order and number text survive', () => {
    const c: TrackCall = { kind: 'track', n: 'a', prJson: '{"z":1,"a":1.50}', id: ID(1), sq: 1, ts: NOW, env: FULL_ENV };
    const text = buildRequests([c], ctx()).requests[0]?.body.toString('utf8') ?? '';
    assert.ok(text.includes('"pr":{"z":1,"a":1.50}'));
  });
});

describe('g: omitted when empty, keys sorted', () => {
  const sameGroups = (g: Record<string, string>): CallEnvelope => ({ ...FULL_ENV, groups: g });

  test('track with groups {} has no g and batches with a call without groups', () => {
    const { requests } = buildRequests(
      [track('a', {}, ID(1), 1, sameGroups({})), track('b', {}, ID(2), 2)],
      ctx(),
    );
    assert.equal(requests.length, 1);
    assert.ok(!('g' in (parsed(at(requests, 0).body) as object)));
  });

  test('state verbs with g {} send no g', () => {
    const { requests } = buildRequests(
      [{ kind: 'identify', id: ID(1), ts: NOW, u: 'u', g: {}, env: FULL_ENV }],
      ctx(),
    );
    assert.ok(!('g' in (parsed(at(requests, 0).body) as object)));
  });

  test('{a,b} and {b,a} share a request and g is written sorted', () => {
    const { requests } = buildRequests(
      [track('a', {}, ID(1), 1, sameGroups({ b: '2', a: '1' })), track('b', {}, ID(2), 2, sameGroups({ a: '1', b: '2' }))],
      ctx(),
    );
    assert.equal(requests.length, 1);
    assert.ok(at(requests, 0).body.toString('utf8').includes('"g":{"a":"1","b":"2"}'));
  });

  test('a state verb writes g sorted too', () => {
    const { requests } = buildRequests(
      [{ kind: 'identify', id: ID(1), ts: NOW, u: 'u', g: { z: '1', m: '2' }, env: FULL_ENV }],
      ctx(),
    );
    assert.ok(at(requests, 0).body.toString('utf8').includes('"g":{"m":"2","z":"1"}'));
  });
});


describe('BufferedCall is a per-kind union (types only)', () => {
  test('illegal state calls do not compile', () => {
    const base = { id: ID(1), ts: NOW, env: FULL_ENV };
    // @ts-expect-error user_delete needs u
    const a: BufferedCall = { kind: 'user_delete', ...base };
    // @ts-expect-error user_delete has no g
    const b: BufferedCall = { kind: 'user_delete', ...base, u: 'u', g: { a: 'b' } };
    // @ts-expect-error group_delete has no u
    const c: BufferedCall = { kind: 'group_delete', ...base, g: { a: 'b' }, u: 'u' };
    // @ts-expect-error group_link needs g
    const d: BufferedCall = { kind: 'group_link', ...base, u: 'u' };
    // @ts-expect-error group_link has no tr
    const e: BufferedCall = { kind: 'group_link', ...base, u: 'u', g: { a: 'b' }, trJson: '{}' };
    assert.equal([a, b, c, d, e].length, 5);
  });
});

test('verbOf maps every call kind to its public verb name', () => {
  const kinds = { track: 'track', identify: 'identify', group_identify: 'groupIdentify', group_link: 'groupLink', group_unlink: 'groupUnlink', user_delete: 'deleteUserProfile', group_delete: 'deleteGroupProfile' };
  for (const [kind, verb] of Object.entries(kinds)) assert.equal(verbOf({ kind } as BufferedCall), verb);
});

describe('ordering keys', () => {
  const U = (u: string): string => JSON.stringify(['u', u]);
  const D = (d: string): string => JSON.stringify(['d', d]);
  const G = (t: string, id: string): string => JSON.stringify(['g', t, id]);
  const ANON = JSON.stringify(['a']);
  const keysOf = (calls: BufferedCall[]): (readonly string[])[] => buildRequests(calls, ctx()).requests.map((r) => r.keys);

  test('a track is keyed by its user, else its device, else the one anonymous key', () => {
    assert.deepEqual(
      keysOf([
        track('a', {}, ID(1), 1, { deviceId: DEVICE, userId: 'u-1', groups: { company: 'acme' } }),
        track('b', {}, ID(2), 2, { deviceId: DEVICE }),
        track('c', {}, ID(3), 3, {}),
        track('d', {}, ID(4), 4, { deviceId: '', userId: '', clientIp: '9.9.9.9' }),
      ]),
      [[U('u-1')], [D(DEVICE)], [ANON], [ANON]],
    );
  });

  test('identify carries its user and its device; group verbs their group; deleteUserProfile only its user', () => {
    const base = { ts: NOW, env: FULL_ENV };
    assert.deepEqual(
      keysOf([
        { kind: 'identify', id: ID(1), u: 'u-1', ...base },
        { kind: 'identify', id: ID(2), u: 'u-2', ts: NOW, env: {} },
        { kind: 'group_identify', id: ID(3), g: { company: 'acme' }, u: 'u-1', ...base },
        { kind: 'group_link', id: ID(4), u: 'u-1', g: { company: 'acme' }, ...base },
        { kind: 'group_unlink', id: ID(5), u: 'u-1', g: { company: 'beta' }, ...base },
        { kind: 'user_delete', id: ID(6), u: 'u-9', ...base },
        { kind: 'group_delete', id: ID(7), g: { company: 'acme' }, ...base },
      ]),
      [
        [U('u-1'), D(DEVICE)],
        [U('u-2')],
        [G('company', 'acme')],
        [U('u-1'), G('company', 'acme')],
        [U('u-1'), G('company', 'beta')],
        [U('u-9')],
        [G('company', 'acme')],
      ],
    );
  });

  test('kinds never collide: a user, a device and a group with the same text are different keys', () => {
    const [a, b, c] = keysOf([
      track('a', {}, ID(1), 1, { userId: 'x' }),
      track('b', {}, ID(2), 2, { deviceId: 'x' }),
      { kind: 'group_delete', id: ID(3), ts: NOW, g: { x: 'x' }, env: {} },
    ]);
    const all = [...(a ?? []), ...(b ?? []), ...(c ?? [])];
    assert.equal(new Set(all).size, 3);
  });
});
