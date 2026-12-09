import './support/trap';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { buildTraits, normalisePath } from '../src/traitops';
import { testdataDir } from './support/paths';

interface Vectors {
  normalise: { name: string; in: string; out: string }[];
  cases: { name: string; tr?: unknown; op?: unknown; valid: boolean; detail?: string }[];
}

const vectors = JSON.parse(readFileSync(join(testdataDir, 'trait-ops-vectors.json'), 'utf8')) as Vectors;

function deepFreeze<T>(o: T): T {
  if (typeof o === 'object' && o !== null) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

function refused(traits: unknown, ops: unknown): { code: string; detail: string } {
  const r = buildTraits(traits, ops);
  if (r.ok) assert.fail('expected a refusal');
  return r;
}

function accepted(traits: unknown, ops?: unknown) {
  const r = buildTraits(traits, ops);
  if (!r.ok) assert.fail(`expected ok, got ${r.code}: ${r.detail}`);
  return r;
}

describe('trait-ops-vectors.json: normalise', () => {
  test('the file has rows', () => {
    assert.ok(vectors.normalise.length > 0);
  });
  for (const row of vectors.normalise) {
    test(row.name, () => {
      assert.equal(normalisePath(row.in), row.out);
    });
  }
});

describe('trait-ops-vectors.json: cases', () => {
  test('the file has accepted and refused cases', () => {
    assert.ok(vectors.cases.length > 0);
    assert.ok(vectors.cases.some((c) => c.valid));
    assert.ok(vectors.cases.some((c) => !c.valid));
  });
  for (const c of vectors.cases) {
    test(`${c.valid ? 'accepts' : 'refuses'}: ${c.name}`, () => {
      const traits = c.tr;
      const ops = c.op;
      if (c.valid) {
        accepted(traits, ops);
        return;
      }
      const r = refused(traits, ops);
      assert.ok(r.code === 'invalid_traits' || r.code === 'invalid_ops', r.code);
      if (c.detail !== undefined) assert.ok(r.detail.includes(c.detail), `detail ${JSON.stringify(r.detail)} lacks ${JSON.stringify(c.detail)}`);
    });
  }
});

describe('not given', () => {
  test('undefined, null and {} are not given, for both', () => {
    for (const v of [undefined, null, {}]) {
      assert.deepEqual(buildTraits(v, v), { ok: true });
    }
  });
  test('an object that encodes to {} is not given', () => {
    assert.deepEqual(buildTraits({ a: undefined }, { add: undefined }), { ok: true });
  });
  test('only the given side is present', () => {
    assert.deepEqual(buildTraits({ a: 1 }, undefined), { ok: true, trJson: '{"a":1}' });
    assert.deepEqual(buildTraits(undefined, { add: { n: 1 } }), { ok: true, opJson: '{"add":{"n":1}}' });
  });
});

describe('null operators mean absent', () => {
  const operand: Record<string, unknown> = {
    setOnce: { a: 1 },
    add: { n: 1 },
    append: { t: 'x' },
    union: { t: 'x' },
    remove: { t: 'x' },
    unset: ['old'],
  };
  for (const name of Object.keys(operand)) {
    for (const nothing of [null, undefined]) {
      test(`${name}: ${String(nothing)} is accepted and absent from the wire`, () => {
        assert.deepEqual(buildTraits(undefined, { [name]: nothing }), { ok: true });
        const mixed = buildTraits(undefined, { [name]: nothing, add: name === 'add' ? nothing : { k: 2 } });
        const only = name === 'add' ? { ok: true } : { ok: true, opJson: '{"add":{"k":2}}' };
        assert.deepEqual(mixed, only);
      });
    }
  }
  test('all-null ops send no op; a mixed object sends only the given operator', () => {
    const allNull = Object.fromEntries(Object.keys(operand).map((k) => [k, null]));
    assert.deepEqual(buildTraits({ a: 1 }, allNull), { ok: true, trJson: '{"a":1}' });
    assert.deepEqual(buildTraits(undefined, { add: null, setOnce: { a: 1 } }), { ok: true, opJson: '{"setOnce":{"a":1}}' });
  });
  test('a non-null bad operand is still refused', () => {
    assert.equal(refused(undefined, { setOnce: 5, add: null }).code, 'invalid_ops');
  });
  test('only the six known operators may be null: an unknown null key is still invalid_ops', () => {
    for (const ops of [{ bogus: null }, { bogus: null, add: { n: 1 } }, { add: null, Add: null }]) {
      assert.equal(refused(undefined, ops).code, 'invalid_ops', JSON.stringify(ops));
    }
  });
  test('an unknown undefined key is absent, as JSON as sent omits it', () => {
    assert.deepEqual(buildTraits(undefined, { bogus: undefined, add: { n: 1 } }), { ok: true, opJson: '{"add":{"n":1}}' });
  });
});

describe('sent as given', () => {
  test('tr keys are not normalised', () => {
    assert.equal(accepted({ 'Address . City': 'x', Plan: { B: 1 } }).trJson, '{"Address . City":"x","Plan":{"B":1}}');
  });
  test('op paths are not normalised; null leaves are sent', () => {
    const r = accepted({ x: null, y: {} }, { add: { 'A.B': 1 }, unset: [' C '] });
    assert.equal(r.trJson, '{"x":null,"y":{}}');
    assert.equal(r.opJson, '{"add":{"A.B":1},"unset":[" C "]}');
  });
  test('operator order and key order are kept', () => {
    assert.equal(accepted(undefined, { unset: ['a'], add: { z: 1, b: 2 } }).opJson, '{"unset":["a"],"add":{"z":1,"b":2}}');
  });
  test('__proto__ and constructor are plain keys in the output', () => {
    assert.equal(accepted(JSON.parse('{"__proto__":1,"constructor":2}') as unknown).trJson, '{"__proto__":1,"constructor":2}');
    assert.equal(accepted(undefined, { append: JSON.parse('{"__proto__":"x"}') as unknown }).opJson, '{"append":{"__proto__":["x"]}}');
  });
  test('non-ASCII, <, > and & are sent raw; U+2028 is escaped', () => {
    assert.equal(accepted({ k: 'سلام<>& ' }).trJson, '{"k":"سلام<>&\\u2028"}');
  });
});

describe('append, union, remove operands are arrays', () => {
  test('a scalar becomes a one-element array, an array is kept in order', () => {
    const r = accepted(undefined, {
      append: { s: 'vip', n: 3, b: false, a: ['x', 'y', 'x'] },
      union: { u: 'a' },
      remove: { r: 0 },
    });
    assert.equal(r.opJson, '{"append":{"s":["vip"],"n":[3],"b":[false],"a":["x","y","x"]},"union":{"u":["a"]},"remove":{"r":[0]}}');
  });
  test('setOnce, add and unset operands are not wrapped', () => {
    assert.equal(accepted(undefined, { setOnce: { a: 'x' }, add: { n: 1 }, unset: ['u'] }).opJson, '{"setOnce":{"a":"x"},"add":{"n":1},"unset":["u"]}');
  });
});

describe('frozen JSON, no live references', () => {
  test('frozen inputs are accepted and not mutated', () => {
    const traits = deepFreeze({ A: { B: [1, { C: 2 }] } });
    const ops = deepFreeze({ append: { t: 'x' }, setOnce: { S: { T: 1 } }, unset: ['U'] });
    const before = JSON.stringify([traits, ops]);
    accepted(traits, ops);
    assert.equal(JSON.stringify([traits, ops]), before);
  });
  test('mutating the inputs afterwards changes nothing already returned', () => {
    const traits: Record<string, unknown> = { plan: 'pro' };
    const ops = { append: { tags: ['a'] as string[] } };
    const r = accepted(traits, ops);
    traits['plan'] = 'free';
    traits['$bad'] = 1;
    ops.append.tags.push('b');
    assert.equal(r.trJson, '{"plan":"pro"}');
    assert.equal(r.opJson, '{"append":{"tags":["a"]}}');
  });
  test('a getter is read once and what was read is what was checked', () => {
    let reads = 0;
    const traits = {
      get plan(): string {
        reads++;
        return reads === 1 ? 'pro' : '$never';
      },
    };
    const r = accepted(traits);
    assert.equal(r.trJson, '{"plan":"pro"}');
    assert.equal(reads, 1);
  });
  test('a -0 operand is sent as 0', () => {
    assert.equal(accepted(undefined, { add: { n: -0 } }).opJson, '{"add":{"n":0}}');
  });
});

describe('never throws, on hostile input', () => {
  const thrower = {
    get boom(): never {
      throw new Error('getter');
    },
  };
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  const proxyAll = new Proxy({}, {
    ownKeys() {
      throw new Error('ownKeys');
    },
    getPrototypeOf() {
      throw new Error('proto');
    },
  });
  const hostile: [string, unknown][] = [
    ['a throwing getter', thrower],
    ['a throwing Proxy', proxyAll],
    ['a cycle', cycle],
    ['a BigInt', { n: 1n }],
    ['NaN', { n: NaN }],
    ['Infinity', { n: Infinity }],
    ['a lone surrogate value', { s: '\ud800' }],
    ['a lone surrogate key', { '\ud800': 1 }],
    ['a toJSON that throws', { toJSON: () => { throw new Error('toJSON'); } }],
  ];
  for (const [name, bad] of hostile) {
    test(`traits: ${name} is invalid_traits`, () => {
      assert.equal(refused(bad, undefined).code, 'invalid_traits');
    });
    test(`ops: ${name} is invalid_ops`, () => {
      assert.equal(refused(undefined, bad).code, 'invalid_ops');
      assert.equal(refused(undefined, { add: { x: bad } }).code, 'invalid_ops');
      assert.equal(refused(undefined, { setOnce: { x: bad } }).code, 'invalid_ops');
      assert.equal(refused(undefined, { unset: [bad] }).code, 'invalid_ops');
    });
  }
  test('a throwing Proxy nested in an operand', () => {
    assert.equal(refused(undefined, { append: { x: [proxyAll] } }).code, 'invalid_ops');
  });
  test('a very deep nest is refused, not a stack overflow', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = { a: deep };
    assert.equal(refused(deep, undefined).code, 'invalid_traits');
    assert.equal(refused(undefined, { setOnce: { x: deep } }).code, 'invalid_ops');
  });
  test('non-object traits and ops are refused', () => {
    for (const bad of [1, 'x', true, [], [1], new Date(0), () => 1, Symbol('s')]) {
      assert.equal(refused(bad, undefined).code, 'invalid_traits');
      assert.equal(refused(undefined, bad).code, 'invalid_ops');
    }
  });
  test('an empty array is not "not given"', () => {
    assert.equal(refused([], undefined).code, 'invalid_traits');
  });
  test('a class instance is not a plain object', () => {
    class Box {
      a = 1;
    }
    assert.equal(refused(new Box(), undefined).code, 'invalid_traits');
    assert.equal(refused(undefined, new Box()).code, 'invalid_ops');
  });
  test('a null-prototype object is a plain object', () => {
    const o = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    assert.equal(accepted(o).trJson, '{"a":1}');
  });
});

describe('codes and details', () => {
  test('a tr violation is invalid_traits, an op violation invalid_ops', () => {
    assert.equal(refused({ $x: 1 }, undefined).code, 'invalid_traits');
    assert.equal(refused(undefined, { add: { $x: 1 } }).code, 'invalid_ops');
    assert.equal(refused(undefined, { nope: { x: 1 } }).code, 'invalid_ops');
  });
  test('a conflict between tr and op is reported on the op', () => {
    assert.equal(refused({ a: 1 }, { unset: ['a'] }).code, 'invalid_ops');
  });
  test('the detail names the reason, not a value', () => {
    const r = refused({ k: 'topsecret' }, { add: { n: 'topsecret' } });
    assert.ok(!r.detail.includes('topsecret'));
  });
  test('a tr violation wins when both are wrong', () => {
    assert.equal(refused({ $x: 1 }, { nope: 1 }).code, 'invalid_traits');
  });
});

describe('count and size caps pinned here (wire.md 4a)', () => {
  const keys = (n: number, v: unknown = 1): Record<string, unknown> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(i)}`, v]));

  test('100 written paths fit across tr and op, the 101st does not', () => {
    accepted(keys(60), { add: prefixed(40) });
    assert.match(refused(keys(60), { add: prefixed(41) }).detail, /more than 100 trait paths/);
  });
  function prefixed(n: number): Record<string, number> {
    return Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${String(i)}`, 1]));
  }
  test('101 leaves of tr are refused, 100 accepted', () => {
    accepted(keys(100));
    assert.match(refused(keys(101), undefined).detail, /more than 100 trait paths/);
  });
  test('101 entries of an add, append, union or remove object are refused before reading', () => {
    for (const name of ['add', 'append', 'union', 'remove']) {
      accepted(undefined, { [name]: prefixed(100) });
      assert.match(refused(undefined, { [name]: prefixed(101) }).detail, /more than 100 trait paths/, name);
    }
  });
  test('null leaves are not written paths: 150 of them plus one value fit', () => {
    accepted({ ...keys(150, null), v: 1 });
  });
  test('1000 visited leaves fit, 1001 are refused (dropped leaves included)', () => {
    const nulls = (n: number): Record<string, unknown> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${String(i)}`, null]));
    accepted(nulls(1000));
    assert.match(refused(nulls(1001), undefined).detail, /more than 1000 trait leaves/);
  });
  test('the leaf ceiling spans tr and every setOnce value', () => {
    const nulls = (n: number, p: string): Record<string, unknown> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${p}${String(i)}`, null]));
    accepted(nulls(500, 'a'), { setOnce: nulls(500, 'b') });
    const r = refused(nulls(501, 'a'), { setOnce: nulls(500, 'b') });
    assert.equal(r.code, 'invalid_ops');
    assert.match(r.detail, /more than 1000 trait leaves/);
  });
  test('add/append/union/remove/unset entries are not leaves of the ceiling', () => {
    const nulls = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`n${String(i)}`, null]));
    accepted(nulls, { add: prefixed(100) });
  });
  test('16 KiB total: 16 values of 1000 bytes fit, 17 do not', () => {
    const big = 'a'.repeat(998); // 1000 bytes with its quotes
    accepted(keys(16, big));
    assert.match(refused(keys(17, big), undefined).detail, /traits over 16KB total/);
  });
  test('the total spans tr and op', () => {
    const big = 'a'.repeat(998);
    accepted(keys(8, big), { setOnce: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`s${String(i)}`, big])) });
    const r = refused(keys(9, big), { setOnce: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`s${String(i)}`, big])) });
    assert.match(r.detail, /traits over 16KB total/);
  });
  test('an unset path counts as a path with a 0-byte value', () => {
    accepted(undefined, { unset: Array.from({ length: 100 }, (_, i) => `p${String(i)}`) });
    assert.match(refused(keys(1), { unset: Array.from({ length: 100 }, (_, i) => `p${String(i)}`) }).detail, /more than 100 trait paths/);
  });
  test('a 128-level nest fits the 256-byte path, a 129-level one does not', () => {
    const nest = (levels: number): unknown => {
      let v: unknown = 1;
      for (let i = 0; i < levels; i++) v = { a: v };
      return v;
    };
    accepted(nest(128));
    assert.match(refused(nest(129), undefined).detail, /trait path over 256 bytes/);
  });
  test('a path is measured in bytes after normalisation, across a multibyte key', () => {
    accepted({ ['م'.repeat(128)]: 1 });
    assert.match(refused({ ['م'.repeat(129)]: 1 }, undefined).detail, /trait path over 256 bytes/);
  });
});

describe('structure of op', () => {
  test('an operator with undefined value is absent', () => {
    assert.deepEqual(buildTraits(undefined, { add: { n: 1 }, unset: undefined }), { ok: true, opJson: '{"add":{"n":1}}' });
  });
  test('an operator given null is absent too', () => {
    for (const name of ['add', 'append', 'union', 'remove', 'setOnce', 'unset']) {
      assert.deepEqual(buildTraits(undefined, { [name]: null }), { ok: true }, name);
    }
  });
  test('unset path keys obey the key rules', () => {
    assert.match(refused(undefined, { unset: ['  '] }).detail, /empty trait key/);
    assert.match(refused(undefined, { unset: ['a.'] }).detail, /empty segment/);
  });
  test('operator path keys obey the key rules', () => {
    assert.match(refused(undefined, { add: { '': 1 } }).detail, /empty trait key/);
    assert.match(refused(undefined, { append: { 'a..b': 1 } }).detail, /empty segment/);
  });
});
