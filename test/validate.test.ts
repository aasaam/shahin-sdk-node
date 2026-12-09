import './support/trap';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';

import { collectorBytes } from '../src/measure';
import { testdataDir } from './support/paths';
import { checkEventName, checkGroups, checkProps, checkTime, checkUserId, goLower, goTrimSpace } from '../src/validate';

function deepFreeze<T>(o: T): T {
  if (typeof o === 'object' && o !== null) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

function code(r: { ok: boolean; code?: string }): string | undefined {
  assert.equal(r.ok, false, 'expected a drop');
  return r.code;
}

function propsOk(props: unknown) {
  const r = checkProps(props);
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.code + ': ' + r.detail}`);
  return r.value;
}

describe('checkEventName (verbs.md track step 1)', () => {
  test('accepts a single-segment seeded name', () => {
    assert.deepEqual(checkEventName('purchase'), { ok: true, value: 'purchase' });
  });
  test('accepts snake_case with digits', () => {
    assert.ok(checkEventName('a1_b2_c3').ok);
  });
  test('accepts exactly 40 chars, rejects 41', () => {
    assert.ok(checkEventName('a'.repeat(40)).ok);
    assert.equal(code(checkEventName('a'.repeat(41))), 'invalid_name');
  });
  test('rejects empty, non-string, uppercase, leading digit or underscore, dash, space, unicode', () => {
    for (const bad of ['', 1, null, undefined, {}, 'Purchase', '1abc', '_abc', 'a-b', 'a b', 'سلام', ' abc', 'abc ']) {
      assert.equal(code(checkEventName(bad)), 'invalid_name', inspect(bad));
    }
  });
  test('rejects the reserved shahin_ prefix, accepts shahin without underscore', () => {
    assert.equal(code(checkEventName('shahin_x')), 'invalid_name');
    assert.equal(code(checkEventName('shahin_')), 'invalid_name');
    assert.ok(checkEventName('shahin').ok);
    assert.ok(checkEventName('shahinx_y').ok);
  });
});

describe('checkUserId (verbs.md identify)', () => {
  test('accepts a plain id and returns it untrimmed', () => {
    assert.deepEqual(checkUserId('u-1'), { ok: true, value: 'u-1' });
    assert.deepEqual(checkUserId('  u-1 '), { ok: true, value: '  u-1 ' });
  });
  test('rejects empty, blank and non-strings', () => {
    for (const bad of ['', ' ', ' \t\n ', 5, null, undefined, {}]) {
      assert.equal(code(checkUserId(bad)), 'invalid_user_id', JSON.stringify(bad));
    }
  });
  test('256 ASCII bytes accepted, 257 rejected', () => {
    assert.ok(checkUserId('a'.repeat(256)).ok);
    assert.equal(code(checkUserId('a'.repeat(257))), 'invalid_user_id');
  });
  test('a 256-byte Persian id (128 chars) is accepted and 257 bytes rejected', () => {
    const fa = 'ب'.repeat(128); // 2 bytes each
    assert.equal(Buffer.byteLength(fa), 256);
    assert.equal(fa.length, 128);
    assert.ok(checkUserId(fa).ok);
    assert.equal(code(checkUserId(fa + 'a')), 'invalid_user_id');
  });
  test('measures bytes, not UTF-16 units: 129 Persian chars is under 256 units but over 256 bytes', () => {
    assert.equal(code(checkUserId('ب'.repeat(129))), 'invalid_user_id');
  });
  test('measures the string as given, padding included', () => {
    assert.equal(code(checkUserId(' ' + 'a'.repeat(256))), 'invalid_user_id');
  });
});

describe('checkGroups (verbs.md group-map rule)', () => {
  const any = { exactlyOne: false };
  const one = { exactlyOne: true };

  test('trims ends and lower-cases keys, trims ids', () => {
    const r = checkGroups({ ' Org ': ' acme ' }, any);
    assert.deepEqual(r, { ok: true, value: { org: 'acme' } });
  });
  test('does not collapse internal whitespace', () => {
    const r = checkGroups({ org: 'a   b' }, any);
    assert.deepEqual(r, { ok: true, value: { org: 'a   b' } });
  });
  test('an empty map is valid unless exactlyOne', () => {
    assert.deepEqual(checkGroups({}, any), { ok: true, value: {} });
    assert.equal(code(checkGroups({}, one)), 'invalid_groups');
  });
  test('exactlyOne accepts one entry, rejects two', () => {
    assert.ok(checkGroups({ org: 'a' }, one).ok);
    assert.equal(code(checkGroups({ org: 'a', team: 'b' }, one)), 'invalid_groups');
  });
  test('five keys accepted, six rejected', () => {
    const five = { a: '1', b: '2', c: '3', d: '4', e: '5' };
    assert.ok(checkGroups(five, any).ok);
    assert.equal(code(checkGroups({ ...five, f: '6' }, any)), 'invalid_groups');
  });
  test('key of 31 chars accepted, 32 rejected; empty key rejected', () => {
    assert.ok(checkGroups({ ['a'.repeat(31)]: 'x' }, any).ok);
    assert.equal(code(checkGroups({ ['a'.repeat(32)]: 'x' }, any)), 'invalid_groups');
    assert.equal(code(checkGroups({ '': 'x' }, any)), 'invalid_groups');
    assert.equal(code(checkGroups({ '  ': 'x' }, any)), 'invalid_groups');
  });
  test('key charset is [a-z0-9_] after lower-casing', () => {
    assert.ok(checkGroups({ 'Org_9': 'x' }, any).ok);
    for (const bad of ['a-b', 'a b', 'سازمان', 'a.b']) {
      assert.equal(code(checkGroups({ [bad]: 'x' }, any)), 'invalid_groups', bad);
    }
  });
  test('two keys equal after trim and lower-casing reject the whole map', () => {
    assert.equal(code(checkGroups({ Org: 'a', ' org': 'b' }, any)), 'invalid_groups');
  });
  test('id: 256 bytes accepted, 257 rejected, bytes not units', () => {
    assert.ok(checkGroups({ org: 'a'.repeat(256) }, any).ok);
    assert.equal(code(checkGroups({ org: 'a'.repeat(257) }, any)), 'invalid_groups');
    assert.ok(checkGroups({ org: 'ب'.repeat(128) }, any).ok);
    assert.equal(code(checkGroups({ org: 'ب'.repeat(129) }, any)), 'invalid_groups');
  });
  test('id length is measured after trimming', () => {
    assert.ok(checkGroups({ org: ' ' + 'a'.repeat(256) + ' ' }, any).ok);
  });
  test('blank or non-string ids reject', () => {
    for (const bad of ['', '  ', 1, null, undefined, {}, ['a']]) {
      assert.equal(code(checkGroups({ org: bad }, any)), 'invalid_groups', JSON.stringify(bad));
    }
  });
  test('one bad entry rejects the whole map (no truncation)', () => {
    assert.equal(code(checkGroups({ ok: 'x', bad: '' }, any)), 'invalid_groups');
  });
  test('a non-object map rejects', () => {
    for (const bad of [null, undefined, 'x', 1, ['a']]) {
      assert.equal(code(checkGroups(bad, any)), 'invalid_groups', JSON.stringify(bad));
    }
  });
  test('does not mutate its input', () => {
    const input = deepFreeze({ ' Org ': ' acme ' });
    assert.ok(checkGroups(input, any).ok);
  });
});

describe('checkProps: shape, lift (verbs.md track steps 2-3)', () => {
  test('non-object props is {}, silently (undefined, null, primitives, a function)', () => {
    for (const bad of [undefined, null, 'x', 5, true, 10n, Symbol('s'), () => 1]) {
      const v = propsOk(bad);
      assert.deepEqual(JSON.parse(v.prJson), {});
      assert.equal(v.prBytes, 0);
      assert.equal('v' in v, false);
      assert.equal('cur' in v, false);
      assert.equal(v.coercedProps, undefined);
    }
  });

  test('an array, a Map, a Set or a toJSON giving no object is {}, reported as coercedProps', () => {
    const cases: [unknown, string][] = [
      [['a'], 'array'],
      [new Map([['value', 5]]), 'map'],
      [new Set([1]), 'set'],
      [new Date(0), 'toJSON'],
      [{ toJSON: () => [1] }, 'array'],
      [{ toJSON: () => 'text', value: 5 }, 'toJSON'],
    ];
    for (const [props, what] of cases) {
      const v = propsOk(props);
      assert.deepEqual([JSON.parse(v.prJson), v.coercedProps, 'v' in v], [{}, what, false], what);
    }
  });

  test('any other object is read as JSON reads it: own enumerable keys, value and currency lifted', () => {
    class Order {
      value = 1200000;
      currency = 'IRR';
      plan = 'pro';
      readonly items = [1, 2];
      get total(): number {
        return this.value * 2;
      }
    }
    const v = propsOk(new Order());
    assert.deepEqual([v.v, v.cur, JSON.parse(v.prJson), v.coercedProps], [1200000, 'IRR', { plan: 'pro', items: [1, 2] }, undefined]);
    assert.equal(v.prJson, JSON.stringify((({ value: _v, currency: _c, ...rest }) => rest)(JSON.parse(JSON.stringify(new Order())) as Record<string, unknown>)));
  });

  test('a boxed primitive is an object, read as one (documented): its own keys, no warning', () => {
    const str = propsOk(new String('ab'));
    assert.deepEqual([str.prJson, str.coercedProps], ['{"0":"a","1":"b"}', undefined]);
    const num = propsOk(new Number(5));
    assert.deepEqual([num.prJson, num.coercedProps, 'v' in num], ['{}', undefined, false]);
  });

  test('getters follow JSON: a prototype getter is not sent, an own enumerable getter is read once', () => {
    let reads = 0;
    const o = Object.defineProperty({ a: 1 }, 'live', {
      enumerable: true,
      get: () => {
        reads++;
        return 'x';
      },
    });
    assert.deepEqual(JSON.parse(propsOk(o).prJson), { a: 1, live: 'x' });
    assert.equal(reads, 1);
    const hidden = Object.defineProperty({ a: 1 }, 'secret', { enumerable: false, value: 's' });
    assert.deepEqual(JSON.parse(propsOk(hidden).prJson), { a: 1 });
  });

  test('a toJSON giving an object is read in its place; one that throws drops the call as unencodable', () => {
    const v = propsOk({ toJSON: (key: string) => ({ value: 7, key }), ignored: true });
    assert.deepEqual([v.v, JSON.parse(v.prJson)], [7, { key: '' }]);
    const r = checkProps({
      toJSON: () => {
        throw new Error('no');
      },
    });
    assert.deepEqual(r.ok ? 'ok' : r.code, 'unencodable');
  });
  test('lifts a finite number value to v and removes it', () => {
    const v = propsOk({ value: 12.5, a: 1 });
    assert.equal(v.v, 12.5);
    assert.deepEqual(JSON.parse(v.prJson), { a: 1 });
  });
  test('value 0 and negative are lifted', () => {
    assert.equal(propsOk({ value: 0 }).v, 0);
    assert.equal(propsOk({ value: -3 }).v, -3);
  });
  test('value: "12" vanishes from pr with no v', () => {
    const v = propsOk({ value: '12', a: 1 });
    assert.equal('v' in v, false);
    assert.deepEqual(JSON.parse(v.prJson), { a: 1 });
  });
  test('non-finite or non-number value vanishes with no v', () => {
    for (const bad of [NaN, Infinity, -Infinity, null, true, {}, [], 10n]) {
      const v = propsOk({ value: bad });
      assert.equal('v' in v, false, inspect(bad));
      assert.deepEqual(JSON.parse(v.prJson), {});
    }
  });
  test('lifts a non-blank currency to cur, as given, and removes it', () => {
    const v = propsOk({ currency: 'irr', a: 1 });
    assert.equal(v.cur, 'irr');
    assert.deepEqual(JSON.parse(v.prJson), { a: 1 });
    assert.equal(propsOk({ currency: ' IRR ' }).cur, ' IRR ');
  });
  test('blank or non-string currency vanishes with no cur', () => {
    for (const bad of ['', '   ', 5, null, {}]) {
      const v = propsOk({ currency: bad });
      assert.equal('cur' in v, false);
      assert.deepEqual(JSON.parse(v.prJson), {});
    }
  });
  test('lifted keys count toward no cap', () => {
    const v = propsOk({ value: 1, currency: 'x'.repeat(5000), ...fillKeys(100) });
    assert.equal(Object.keys(JSON.parse(v.prJson) as object).length, 100);
  });
  test('does not mutate a deep-frozen input, and pr is a fresh object', () => {
    const input = deepFreeze({ value: 3, currency: 'IRR', a: { b: [1, 2] } });
    const v = propsOk(input);
    assert.deepEqual(JSON.parse(v.prJson), { a: { b: [1, 2] } });
    assert.ok('value' in input && 'currency' in input);
  });
  test('a __proto__ key is an ordinary own key of pr', () => {
    const input = JSON.parse('{"__proto__": {"x": 1}, "a": 1}') as unknown;
    const v = propsOk(input);
    assert.equal(v.prJson, '{"__proto__":{"x":1},"a":1}');
  });
  test('undefined, function and symbol values are omitted as JSON would', () => {
    const v = propsOk({ a: undefined, b: () => 1, c: Symbol('s'), d: 1 });
    assert.deepEqual(Object.keys(JSON.parse(v.prJson) as object), ['d']);
  });
  test('null-prototype props are plain', () => {
    const o = Object.create(null) as Record<string, unknown>;
    o['a'] = 1;
    assert.deepEqual(JSON.parse(propsOk(o).prJson), { a: 1 });
  });
});

describe('checkProps: reserved shahin_ keys (wire.md section 3c)', () => {
  test('drops shahin_* keys on the normalized key and carries on', () => {
    const v = propsOk({ shahin_x: 1, ' SHAHIN_Y ': 2, Shahin_z: 3, keep: 4, shahin: 5 });
    assert.deepEqual(JSON.parse(v.prJson), { keep: 4, shahin: 5 });
  });
  test('the drop happens before the caps and before the collision check', () => {
    const v = propsOk({ shahin_big: 'x'.repeat(5000), shahin_a: 1, SHAHIN_A: 2 });
    assert.deepEqual(JSON.parse(v.prJson), {});
    assert.equal(v.prBytes, 0);
  });
  test('a dropped shahin_ key counts toward no cap', () => {
    const v = propsOk({ ...fillKeys(100), shahin_extra: 1 });
    assert.equal(Object.keys(JSON.parse(v.prJson) as object).length, 100);
  });
});

function fillKeys(n: number): Record<string, number> {
  const o: Record<string, number> = {};
  for (let i = 0; i < n; i++) o[`k${String(i)}`] = i;
  return o;
}

describe('checkProps: caps (wire.md section 7)', () => {
  test('100 keys accepted, 101 rejected', () => {
    assert.ok(checkProps(fillKeys(100)).ok);
    assert.equal(code(checkProps(fillKeys(101))), 'props_too_large');
  });
  test('keys colliding after trim + lower-case reject the call', () => {
    assert.equal(code(checkProps({ Foo: 1, ' foo': 2 })), 'invalid_props');
    assert.equal(code(checkProps({ 'A': 1, a: 2 })), 'invalid_props');
  });
  test('a value of exactly 1024 bytes is accepted, 1025 rejected', () => {
    // a JSON string costs 2 quotes + content
    assert.ok(checkProps({ a: 'x'.repeat(1022) }).ok);
    assert.equal(code(checkProps({ a: 'x'.repeat(1023) })), 'props_too_large');
  });
  test('the 1024 measure is Go json.Marshal: <>& cost 6, Persian stays raw', () => {
    assert.ok(checkProps({ a: '<'.repeat(170) + 'xx' }).ok); // 2 + 170*6 + 2 = 1024
    assert.equal(code(checkProps({ a: '<'.repeat(170) + 'xxx' })), 'props_too_large');
    assert.ok(checkProps({ a: 'ب'.repeat(511) }).ok); // 2 + 1022
    assert.equal(code(checkProps({ a: 'ب'.repeat(512) })), 'props_too_large');
  });
  test('nested values are measured as compact JSON', () => {
    const inner = 'x'.repeat(1024 - 2 - 6 - 1); // {"k":"..."} = 8 + len? computed below
    const ok = { k: inner };
    const n = collectorBytes(JSON.stringify(ok));
    assert.ok(n <= 1024);
    assert.ok(checkProps({ a: ok }).ok);
    assert.equal(code(checkProps({ a: { k: inner + 'x'.repeat(1024 - n + 1) } })), 'props_too_large');
    assert.ok(checkProps({ a: { k: inner + 'x'.repeat(1024 - n) } }).ok);
  });
  test('numbers and booleans are measured as Go writes them', () => {
    const v = propsOk({ a: 1.5, b: true, c: null });
    assert.equal(v.prBytes, 3 + 4 + 4);
  });
  test('total of 16 KiB is accepted, one byte more rejected', () => {
    const sixteen: Record<string, string> = {};
    for (let i = 0; i < 15; i++) sixteen[`k${String(i)}`] = 'x'.repeat(1022); // 15 * 1024
    sixteen['last'] = 'x'.repeat(1024 - 2); // brings to 16 * 1024 = 16384
    const v = propsOk(sixteen);
    assert.equal(v.prBytes, 16384);
    sixteen['more'] = '';
    assert.equal(code(checkProps(sixteen)), 'props_too_large'); // + 2 bytes
    const near: Record<string, string> = {};
    for (let i = 0; i < 15; i++) near[`k${String(i)}`] = 'x'.repeat(1022);
    near['last'] = 'x'.repeat(1022 - 1);
    near['tail'] = ''; // 15*1024 + 1023 + 2 = 16385
    assert.equal(code(checkProps(near)), 'props_too_large');
  });
  test('key bytes do not count toward the total', () => {
    const o: Record<string, string> = {};
    for (let i = 0; i < 16; i++) o['k'.repeat(90) + String(i).padStart(2, '0')] = 'x'.repeat(1022);
    assert.equal(propsOk(o).prBytes, 16384);
  });
  test('a breach drops the whole call, never a single key', () => {
    assert.equal(code(checkProps({ ok: 1, big: 'x'.repeat(2000) })), 'props_too_large');
  });
});

describe('checkProps: unencodable values', () => {
  const cyc: Record<string, unknown> = {};
  cyc['self'] = cyc;
  for (const [name, bad] of [
    ['cycle', cyc],
    ['bigint', 10n],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['lone surrogate', 'a\ud800'],
    ['nested lone surrogate', { k: ['\udc00'] }],
    ['throwing toJSON', { toJSON: () => { throw new Error('x'); } }],
  ] as const) {
    test(`${name} drops the call as unencodable`, () => {
      const r = checkProps({ ok: 1, a: bad });
      assert.equal(code(r), 'unencodable');
    });
  }
  test('a lone surrogate in a prop key drops the call as unencodable', () => {
    assert.equal(code(checkProps({ ['a\ud800']: 1 })), 'unencodable');
  });
  test('a throwing getter drops the call as unencodable', () => {
    const o = {};
    Object.defineProperty(o, 'g', { enumerable: true, get() { throw new Error('boom'); } });
    assert.equal(code(checkProps(o)), 'unencodable');
  });
  test('detail never echoes a prop value', () => {
    const r = checkProps({ secret: 'TOPSECRET'.repeat(300) });
    assert.equal(r.ok, false);
    const detail = (r as { detail: string }).detail;
    assert.ok(!detail.includes('TOPSECRET'));
    assert.ok(detail.includes('secret'));
  });
});

describe('checkTime (verbs.md track step 6)', () => {
  test('undefined and null are not given', () => {
    assert.deepEqual(checkTime(undefined), { ok: true, value: undefined });
    assert.deepEqual(checkTime(null), { ok: true, value: undefined });
  });
  test('integers of any sign, zero included, are epoch ms as given', () => {
    for (const n of [0, 1, 1790000000000, -1, -5000]) {
      assert.deepEqual(checkTime(n), { ok: true, value: n }, String(n));
    }
  });
  test('-0 is sent as 0', () => {
    const r = checkTime(-0);
    assert.ok(r.ok);
    assert.ok(Object.is((r as { value: unknown }).value, 0));
  });
  test('a valid Date becomes its epoch ms', () => {
    assert.deepEqual(checkTime(new Date(1790000000123)), { ok: true, value: 1790000000123 });
    assert.deepEqual(checkTime(new Date(0)), { ok: true, value: 0 });
  });
  test('an invalid Date is invalid_time', () => {
    assert.equal(code(checkTime(new Date(NaN))), 'invalid_time');
  });
  test('non-integers, non-finite, non-safe, and other types are invalid_time', () => {
    for (const bad of [1.5, NaN, Infinity, -Infinity, 1e21, 2 ** 53, '1790000000000', true, {}, 10n]) {
      assert.equal(code(checkTime(bad)), 'invalid_time', inspect(bad));
    }
  });
  test('the largest safe integer is accepted', () => {
    assert.ok(checkTime(Number.MAX_SAFE_INTEGER).ok);
  });
});

describe('frozen JSON, reserved report, never-throw', () => {
  test('mutating the caller nested object after an ok check does not change prJson', () => {
    const nested = { k: 'a' };
    const arr = [1];
    const input = { n: nested, arr };
    const v = propsOk(input);
    const before = v.prJson;
    nested.k = 'x'.repeat(5000);
    arr.push(2);
    input.n = { k: 'changed' };
    assert.equal(v.prJson, before);
    assert.equal(before, '{"n":{"k":"a"},"arr":[1]}');
  });
  test('prJson is the compact encoding of the final pr, order kept', () => {
    const v = propsOk({ b: 1, value: 2, shahin_z: 3, a: 'x<' });
    assert.equal(v.prJson, '{"b":1,"a":"x<"}');
    assert.equal(v.prBytes, 1 + 9); // 1, and "x<" = 2 quotes + x + 6
  });
  test('reservedDropped lists the original names, call still ok', () => {
    const v = propsOk({ shahin_x: 1, ' SHAHIN_Y ': 2, keep: 3 });
    assert.deepEqual(v.reservedDropped, ['shahin_x', ' SHAHIN_Y ']);
    assert.equal(v.prJson, '{"keep":3}');
  });
  test('reservedDropped is empty when nothing was dropped', () => {
    assert.deepEqual(propsOk({ a: 1 }).reservedDropped, []);
    assert.deepEqual(propsOk(undefined).reservedDropped, []);
  });
  test('coercedKeys names each prop whose value held a Map, a Set or an empty class instance; the call is ok', () => {
    class Empty {
      describe(): string {
        return 'nothing own';
      }
    }
    const v = propsOk({ m: new Map([['k', 1]]), s: new Set([1]), e: new Empty(), deep: { x: [new Map()] }, ok: { a: 1 }, d: new Date(0) });
    assert.deepEqual(v.coercedKeys, ['m', 's', 'e', 'deep']);
    assert.equal(v.prJson, '{"m":{},"s":{},"e":{},"deep":{"x":[{}]},"ok":{"a":1},"d":"1970-01-01T00:00:00.000Z"}');
    assert.deepEqual(propsOk({ a: 1 }).coercedKeys, []);
  });
  test('checkGroups never throws on a throwing getter', () => {
    const o = {};
    Object.defineProperty(o, 'org', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(code(checkGroups(o, { exactlyOne: false })), 'invalid_groups');
  });
  test('checkGroups and checkProps never throw on a Proxy whose traps throw', () => {
    const boom = (): never => {
      throw new Error('trap');
    };
    const proxy = new Proxy({}, { getPrototypeOf: boom, ownKeys: boom, get: boom });
    assert.equal(code(checkGroups(proxy, { exactlyOne: false })), 'invalid_groups');
    assert.equal(code(checkProps(proxy)), 'unencodable');
    assert.equal(code(checkTime(proxy)), 'invalid_time');
  });
  test('checkTime never throws on a Date whose getTime throws', () => {
    const d = new Date(0);
    d.getTime = () => {
      throw new Error('x');
    };
    assert.equal(code(checkTime(d)), 'invalid_time');
  });
  test('the scalar checks never throw on hostile values', () => {
    const boom = (): never => {
      throw new Error('trap');
    };
    const proxy = new Proxy({}, { getPrototypeOf: boom, get: boom });
    assert.equal(code(checkEventName(proxy)), 'invalid_name');
    assert.equal(code(checkUserId(proxy)), 'invalid_user_id');
  });
});

describe('goTrimSpace (Go strings.TrimSpace)', () => {
  const NEL = '\u0085';
  const BOM = '\ufeff';
  const NBSP = '\u00a0';

  test('trims U+0085, keeps U+FEFF, trims U+00A0', () => {
    assert.equal(goTrimSpace(`${NEL}x${NEL}`), 'x');
    assert.equal(goTrimSpace(`${BOM}x${BOM}`), `${BOM}x${BOM}`);
    assert.equal(goTrimSpace(`${NBSP}x${NBSP}`), 'x');
  });
  test('trims the ASCII spaces and the Unicode White_Space set at both ends only', () => {
    assert.equal(goTrimSpace(' \t\n\v\f\ra b\u2028\u3000'), 'a b');
    assert.equal(goTrimSpace('\u1680x\u205f'), 'x');
    assert.equal(goTrimSpace('x\u202f'), 'x');
    assert.equal(goTrimSpace('\u2000\u200ax\u2009'), 'x');
  });
  test('keeps zero-width space and the Mongolian vowel separator (not White_Space)', () => {
    assert.equal(goTrimSpace('\u200bx\u200b'), '\u200bx\u200b');
    assert.equal(goTrimSpace('\u180ex\u180e'), '\u180ex\u180e');
  });
  test('an all-space or empty string trims to empty', () => {
    assert.equal(goTrimSpace(''), '');
    assert.equal(goTrimSpace(` ${NEL}${NBSP}`), '');
  });
  test('trims each vector normalise row to the expected output (with goLower)', () => {
    const file = JSON.parse(readFileSync(join(testdataDir, 'trait-ops-vectors.json'), 'utf8')) as { normalise: { in: string; out: string }[] };
    assert.ok(file.normalise.length > 0, 'no normalise rows');
    for (const row of file.normalise) {
      assert.equal(row.in.split('.').map((seg) => goLower(goTrimSpace(seg))).join('.'), row.out, row.in);
    }
  });
  test('linear: a 1 MiB string with a long interior whitespace run', () => {
    const big = ' \u0085\t' + 'a' + ' '.repeat(1 << 19) + 'b' + 'x'.repeat(1 << 19) + '\u3000 ';
    const t0 = process.hrtime.bigint();
    const out = goTrimSpace(big);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.equal(out, big.slice(3, big.length - 2));
    assert.ok(ms < 250, `took ${String(ms)} ms`);
  });
  test('goLower: U+0130 lowers to i alone, no final sigma', () => {
    assert.equal(goLower('\u0130d'), 'id');
    assert.equal(goLower('\u039f\u0394\u039f\u03a3'), '\u03bf\u03b4\u03bf\u03c3');
  });
  test('group keys and prop keys lower the Go way', () => {
    assert.deepEqual(checkGroups({ '\u0130d': 'x' }, { exactlyOne: false }), { ok: true, value: { id: 'x' } });
    assert.equal(code(checkProps({ '\u0130': 1, i: 2 })), 'invalid_props');
  });
  test('the collector-mirroring validations use it: group key and id', () => {
    const ok = checkGroups({ [`${NEL}Plan${NEL}`]: `${NEL}abc${NEL}` }, { exactlyOne: false });
    assert.deepEqual(ok, { ok: true, value: { plan: 'abc' } });
    assert.equal(code(checkGroups({ [`${BOM}plan`]: 'x' }, { exactlyOne: false })), 'invalid_groups');
    const bom = checkGroups({ plan: `${BOM}abc` }, { exactlyOne: false });
    assert.deepEqual(bom, { ok: true, value: { plan: `${BOM}abc` } });
    assert.equal(code(checkGroups({ plan: NEL }, { exactlyOne: false })), 'invalid_groups');
  });
  test('the collector-mirroring validations use it: userId blank check', () => {
    assert.equal(code(checkUserId(NEL)), 'invalid_user_id');
    assert.equal(code(checkUserId(`${NBSP}${NEL}`)), 'invalid_user_id');
    assert.ok(checkUserId(BOM).ok);
  });
  test('the collector-mirroring validations use it: shahin_ prop key and currency', () => {
    assert.deepEqual(propsOk({ [`${NEL}shahin_x`]: 1 }).reservedDropped, [`${NEL}shahin_x`]);
    assert.deepEqual(propsOk({ [`${BOM}shahin_x`]: 1 }).reservedDropped, []);
    assert.equal(propsOk({ [`${NEL}Dup`]: 1 }).prBytes, 1);
    assert.equal(code(checkProps({ a: 1, [`${NEL}a${NEL}`]: 2 })), 'invalid_props');
    assert.equal(propsOk({ a: 1, [`${BOM}a`]: 2 }).prBytes, 2);
  });
  test('currency: U+0085 is blank (not lifted), U+FEFF is not blank (lifted)', () => {
    assert.equal(propsOk({ currency: NEL }).cur, undefined);
    assert.equal(propsOk({ currency: BOM }).cur, BOM);
  });
});

test('a lone surrogate in a userId, a group id or a currency is refused; a valid pair is not', () => {
  assert.equal(code(checkUserId('a\ud800')), 'invalid_user_id');
  assert.equal(code(checkUserId('a\udc00b')), 'invalid_user_id');
  assert.ok(checkUserId('a😀').ok);
  assert.equal(code(checkGroups({ company: 'x\ud800' }, { exactlyOne: false })), 'invalid_groups');
  assert.ok(checkGroups({ company: '😀' }, { exactlyOne: false }).ok);
  assert.equal(code(checkProps({ currency: 'I\ud800' })), 'unencodable');
  assert.equal(propsOk({ currency: '😀' }).cur, '😀');
});
