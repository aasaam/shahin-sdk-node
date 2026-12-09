import './support/trap';

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { fakeClock, fakeTimers, randomCursor, RecordingTransport } from './support/fakes';
import { assertRequestsEqual } from './support/fixtures';
import type { ExpectedRequest } from './support/fixtures';

function req(over: Partial<ExpectedRequest> = {}): ExpectedRequest {
  return {
    method: 'POST',
    url: { base: 'https://collector.test/', query: { i: '000000000000', m: 'e_named', wv: '1' } },
    headers: { 'content-type': 'application/json' },
    body: { ar: { c_t: 1790000000 }, en: [{ n: 'a', pr: {}, id: 'x', sq: 1, ts: 1790000000000 }] },
    ...over,
  };
}

function withBody(body: unknown): ExpectedRequest {
  return req({ body });
}

describe('assertRequestsEqual', () => {
  test('passes on equal requests; query order, content-type parameters and extra recorded headers are fine', () => {
    const actual = req({
      url: { base: 'https://collector.test/', query: { wv: '1', m: 'e_named', i: '000000000000' } },
      headers: { 'content-type': 'Application/JSON; charset=utf-8', 'x-extra': '1' },
    });
    assertRequestsEqual([actual], [req()]);
  });

  test('fails on a different request count', () => {
    assert.throws(() => { assertRequestsEqual([], [req()]); }, /request count/);
    assert.throws(() => { assertRequestsEqual([req()], []); }, /request count/);
  });

  test('fails on method, url, query and header differences', () => {
    assert.throws(() => { assertRequestsEqual([req({ method: 'GET' })], [req()]); }, /method/);
    assert.throws(() => { assertRequestsEqual([req({ url: { base: 'https://other/', query: {} } })], [req()]); }, /url base/);
    assert.throws(() => { assertRequestsEqual([req({ url: { base: 'https://collector.test/', query: { i: '1' } } })], [req()]); }, /query/);
    assert.throws(() => { assertRequestsEqual([req({ headers: {} })], [req()]); }, /header content-type is missing/);
    assert.throws(() => { assertRequestsEqual([req({ headers: { 'content-type': 'text/plain' } })], [req()]); }, /content-type/);
  });

  test('an empty object is not an empty array', () => {
    assert.throws(() => { assertRequestsEqual([withBody({ pr: [] })], [withBody({ pr: {} })]); }, /body/);
    assert.throws(() => { assertRequestsEqual([withBody({ pr: {} })], [withBody({ pr: [] })]); }, /body/);
  });

  test('numbers compare by value, but extra or missing fields fail', () => {
    assertRequestsEqual([withBody({ v: 249000 })], [withBody(JSON.parse('{"v": 249000.0}'))]);
    assert.throws(() => { assertRequestsEqual([withBody({ v: 1, extra: 1 })], [withBody({ v: 1 })]); }, /body/);
    assert.throws(() => { assertRequestsEqual([withBody({ v: 1 })], [withBody({ v: 1, extra: 1 })]); }, /body/);
  });

  test('ts, sq and c_t must be integers', () => {
    const body = (patch: Record<string, unknown>): unknown => ({ ar: { c_t: 1, ...patch }, en: [{ ts: 1, sq: 1 }] });
    assert.throws(() => { assertRequestsEqual([withBody(body({ c_t: 1.5 }))], [withBody(body({ c_t: 1.5 }))]); }, /c_t/);
    const ev = (e: Record<string, unknown>): unknown => ({ en: [e] });
    assert.throws(() => { assertRequestsEqual([withBody(ev({ ts: 1.5 }))], [withBody(ev({ ts: 1.5 }))]); }, /ts/);
    assert.throws(() => { assertRequestsEqual([withBody(ev({ sq: '1' }))], [withBody(ev({ sq: '1' }))]); }, /sq/);
    assert.throws(() => { assertRequestsEqual([withBody({ ts: 0.5 })], [withBody({ ts: 0.5 })]); }, /body\.ts/);
  });

  test('a prop named ts is not an envelope field', () => {
    const b = { en: [{ ts: 1, pr: { ts: 1.5 } }] };
    assertRequestsEqual([withBody(b)], [withBody(b)]);
  });
});

describe('randomCursor', () => {
  test('hands out bytes in order and accepts an exact read', () => {
    const c = randomCursor([1, 2, 3, 4]);
    assert.deepEqual([...c.random(2)], [1, 2]);
    assert.deepEqual([...c.random(2)], [3, 4]);
    c.assertConsumed();
  });
  test('fails on unread bytes', () => {
    const c = randomCursor([1, 2, 3]);
    c.random(2);
    assert.throws(() => {
      c.assertConsumed();
    }, /consumed 2 of 3/);
  });
  test('fails on a read past the end', () => {
    const c = randomCursor([1]);
    assert.deepEqual([...c.random(2)], [1, 0]);
    assert.throws(() => {
      c.assertConsumed();
    }, /1 byte\(s\) past/);
  });
});

test('fakeTimers fire only when advance reaches them, earliest first; cancel disarms', () => {
  const clock = fakeClock(1000);
  const timers = fakeTimers(clock);
  const fired: string[] = [];
  timers.set(() => fired.push('b'), 20);
  timers.set(() => fired.push('a'), 10);
  const c = timers.set(() => fired.push('c'), 15);
  c.cancel();
  assert.equal(timers.armed(), 2);
  timers.advance(9);
  assert.deepEqual(fired, []);
  timers.advance(11);
  assert.deepEqual(fired, ['a', 'b']);
  assert.equal(clock.now(), 1020);
  assert.equal(timers.armed(), 0);
});

test('fakeClock only moves on advance', () => {
  const c = fakeClock(10);
  assert.equal(c.now(), 10);
  c.advance(5);
  assert.equal(c.now(), 15);
});

test('RecordingTransport records the fixture shape and answers 200', async () => {
  const t = new RecordingTransport();
  const out = await t.send(
    { mode: 'e_named', url: 'https://collector.test/p/?i=abc&m=e_named', body: Buffer.from('{"a":{}}'), callCount: 1, keys: [] },
    new AbortController().signal,
  );
  assert.deepEqual(out, { kind: 'success', status: 200 });
  assert.deepEqual(t.requests, [
    {
      method: 'POST',
      url: { base: 'https://collector.test/p/', query: { i: 'abc', m: 'e_named' } },
      headers: { 'content-type': 'application/json' },
      body: { a: {} },
    },
  ]);
});

test('RecordingTransport answers from its script through the real classifier, then 200, and runs onAttempt in flight', async () => {
  const clock = fakeClock(1_000_000);
  const t = new RecordingTransport(
    [
      { error: 'network' },
      { error: 'timeout' },
      { status: 503, headers: { 'retry-after': '2' } },
      { status: 500, body: '1' },
      { status: 413, body: '{"code":200}' },
      { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>' },
      { status: 429, headers: { 'retry-after': 'Thu, 01 Jan 1970 00:16:50 GMT' } },
    ],
    clock.now,
  );
  const seen: number[] = [];
  t.onAttempt = (k) => {
    seen.push(k);
    assert.equal(t.requests.length, k + 1, 'the attempt is recorded before onAttempt runs');
  };
  const req = { mode: 'e_named', url: 'https://collector.test/?m=e_named', body: Buffer.from('{}'), callCount: 1, keys: [] };
  const outs = [];
  for (let i = 0; i < 8; i++) outs.push(await t.send(req, new AbortController().signal));
  assert.deepEqual(outs, [
    { kind: 'retryable', cause: 'network', snippet: '' },
    { kind: 'retryable', cause: 'timeout', snippet: '' },
    { kind: 'retryable', status: 503, retryAfterMs: 2000, cause: 'status', snippet: '' },
    { kind: 'retryable', status: 500, cause: 'status', snippet: '1' },
    { kind: 'rejected', status: 413, snippet: '{"code":200}' },
    { kind: 'success', status: 200 },
    { kind: 'retryable', status: 429, retryAfterMs: 10_000, cause: 'status', snippet: '' },
    { kind: 'success', status: 200 },
  ]);
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6, 7]);
});
