import './support/trap';

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

import { encodeWire, hasLoneSurrogate, isPlainObject } from '../src/encode';

function json(value: unknown): string {
  const r = encodeWire(value);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.reason}`);
  return r.json;
}

function reason(value: unknown): string {
  const r = encodeWire(value);
  assert.ok(!r.ok, 'expected a failure');
  return r.reason;
}

describe('hasLoneSurrogate', () => {
  test('detects lone high and low surrogates anywhere', () => {
    assert.equal(hasLoneSurrogate('\ud800'), true);
    assert.equal(hasLoneSurrogate('\udc00'), true);
    assert.equal(hasLoneSurrogate('a\ud800'), true);
    assert.equal(hasLoneSurrogate('\ud800a'), true);
    assert.equal(hasLoneSurrogate('\udc00\ud800'), true);
  });

  test('accepts paired surrogates and plain text', () => {
    assert.equal(hasLoneSurrogate(''), false);
    assert.equal(hasLoneSurrogate('abc'), false);
    assert.equal(hasLoneSurrogate('\u{1F600}'), false);
    assert.equal(hasLoneSurrogate('x\u{1F600}y\u{10FFFF}'), false);
    assert.equal(hasLoneSurrogate('سلام'), false);
  });
});

test('isPlainObject: Object.prototype or null prototype only', () => {
  for (const yes of [{}, { a: 1 }, Object.create(null)]) assert.equal(isPlainObject(yes), true);
  for (const no of [null, undefined, [], new Map(), new Date(0), 'x', 1, () => 1]) assert.equal(isPlainObject(no), false, inspect(no));
});

describe('encodeWire: output', () => {
  test('compact JSON with raw unicode and unescaped <>&/', () => {
    assert.equal(json({ a: 'a<b>&/ سلام', n: [1, 2] }), '{"a":"a<b>&/ سلام","n":[1,2]}');
  });

  test('U+2028 and U+2029 become 6-byte escapes, nothing else differs', () => {
    assert.equal(json('x\u2028y\u2029z'), '"x\\u2028y\\u2029z"');
    assert.equal(json('\n\u0001"\\'), JSON.stringify('\n\u0001"\\'));
  });

  test('1e21 prints as 1e+21', () => {
    assert.equal(json(1e21), '1e+21');
  });

  test('-0 prints as 0', () => {
    assert.deepEqual(encodeWire([-0, 0, { a: -0 }]), { ok: true, json: '[0,0,{"a":0}]' });
    assert.deepEqual(encodeWire(1), { ok: true, json: '1' });
  });

  test('coerced: a Map, a Set or an empty non-plain object is flagged, at any depth', () => {
    class Empty {
      describe(): string {
        return 'nothing own';
      }
    }
    for (const v of [new Map([['k', 1]]), new Set([1]), new Empty(), new Error('x'), /re/, new WeakMap(), { a: [new Map()] }]) {
      const r = encodeWire(v);
      assert.ok(r.ok);
      assert.equal(r.coerced, true, Object.prototype.toString.call(v));
    }
  });

  test('coerced: plain values, wrappers, Dates and classes with fields are not flagged', () => {
    class Box {
      a = 1;
    }
    const plain = [{}, [], { a: { b: [] } }, Object.create(null), new Box(), new Date(0), new Number(1), new String('s'), new Boolean(false), null, 1, 'x'];
    for (const v of plain) {
      const r = encodeWire(v);
      assert.ok(r.ok);
      assert.equal('coerced' in r, false, inspect(v));
    }
  });

  test('a paired surrogate (emoji) is fine, in values and keys', () => {
    assert.equal(json({ '\u{1F600}': '\u{1F600}' }), '{"😀":"😀"}');
  });

  test('toJSON is honoured: Date encodes to its ISO string', () => {
    assert.equal(json({ d: new Date(Date.UTC(2026, 10, 7)) }), '{"d":"2026-11-07T00:00:00.000Z"}');
  });

  test('a class instance encodes its own enumerable props', () => {
    class Box {
      a = 1;
      b = 'x';
    }
    assert.equal(json(new Box()), '{"a":1,"b":"x"}');
  });

  test('undefined, functions and symbols: omitted as members, null in arrays', () => {
    const o = { a: undefined, b: () => 1, c: Symbol('s'), d: 1 };
    assert.equal(json(o), '{"d":1}');
    assert.equal(json([undefined, () => 1, Symbol('s')]), '[null,null,null]');
  });

  test('top-level undefined has no members to omit and encodes as null', () => {
    assert.equal(json(undefined), 'null');
  });

  test('a frozen input is not mutated', () => {
    const inner = Object.freeze({ x: [1, 2] });
    const input = Object.freeze({ inner, s: 'a<b' });
    const before = JSON.stringify(input);
    encodeWire(input);
    assert.equal(JSON.stringify(input), before);
  });

  test('a shared (non-cyclic) reference used twice is not a cycle', () => {
    const shared = { v: 1 };
    assert.equal(json({ a: shared, b: shared, c: [shared, shared] }), '{"a":{"v":1},"b":{"v":1},"c":[{"v":1},{"v":1}]}');
  });
});

describe('encodeWire: failure reasons', () => {
  test('throwing getter', () => {
    assert.equal(
      reason({
        get boom(): number {
          throw new Error('nope');
        },
      }),
      'throws',
    );
  });

  test('throwing toJSON', () => {
    assert.equal(
      reason({
        toJSON(): never {
          throw new Error('nope');
        },
      }),
      'throws',
    );
  });

  test('a revoked Proxy and a throwing Proxy trap', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.equal(reason(proxy), 'throws');
    assert.equal(reason({ p: proxy }), 'throws');
    const trapped = new Proxy(
      {},
      {
        ownKeys(): never {
          throw new Error('trap');
        },
      },
    );
    assert.equal(reason(trapped), 'throws');
  });

  test('nested object cycle', () => {
    const a: Record<string, unknown> = { n: { deep: {} } };
    ((a['n'] as Record<string, unknown>)['deep'] as Record<string, unknown>)['back'] = a;
    assert.equal(reason(a), 'cycle');
  });

  test('self cycle and a cycle through an array', () => {
    const self: Record<string, unknown> = {};
    self['me'] = self;
    assert.equal(reason(self), 'cycle');
    const arr: unknown[] = [1];
    arr.push({ list: arr });
    assert.equal(reason(arr), 'cycle');
  });

  test('BigInt, bare or nested', () => {
    assert.equal(reason(1n), 'bigint');
    assert.equal(reason({ a: [{ b: 10n }] }), 'bigint');
  });

  test('non-finite numbers inside an array and an object', () => {
    assert.equal(reason([1, NaN]), 'non_finite');
    assert.equal(reason([-Infinity]), 'non_finite');
    assert.equal(reason({ a: { b: Infinity } }), 'non_finite');
    assert.equal(reason(NaN), 'non_finite');
  });

  test('lone surrogates in a value', () => {
    assert.equal(reason('\ud800'), 'lone_surrogate');
    assert.equal(reason({ a: ['ok', 'x\udfffy'] }), 'lone_surrogate');
  });

  test('a lone high surrogate and a lone low surrogate in a key', () => {
    assert.equal(reason({ ['k\ud800']: 1 }), 'lone_surrogate');
    assert.equal(reason({ ['\udc00k']: 1 }), 'lone_surrogate');
  });

  test('never throws, whatever the input', () => {
    const inputs: unknown[] = [null, undefined, 1n, Symbol('s'), () => 1, new Map(), new Set([1]), Object.create(null)];
    for (const input of inputs) {
      assert.doesNotThrow(() => encodeWire(input));
    }
  });
});
