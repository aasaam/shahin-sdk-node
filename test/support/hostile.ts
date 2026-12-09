// Hostile values for the fuzz suite, as plain data. A `Spec` is JSON-able, so a
// failing run prints a readable counterexample and shrinks; `materialize` builds
// the real (fresh, possibly cyclic or trapped) value inside the property.
import fc from 'fast-check';

export type LeafTag =
  | 'undefined' | 'null' | 'true' | 'false' | 'negzero' | 'nan' | 'inf' | 'ninf' | 'bigint' | 'symbol'
  | 'loneHigh' | 'loneLow' | 'loneMid' | 'big100k' | 'emptyStr' | 'padded' | 'fn'
  | 'proxyThrow' | 'proxyThrowFn' | 'proxyThrowArr' | 'proxyRevoked' | 'proxyRevokedArr'
  | 'getterThrow' | 'toJSONThrow' | 'toJSONBig' | 'toJSONCycle'
  | 'map' | 'set' | 'classInst' | 'classEmpty' | 'nullProto' | 'symbolKeys' | 'typedArray' | 'boxedStr' | 'boxedNum'
  | 'regexp' | 'error' | 'dateBad' | 'dateInvalid' | 'dateOk' | 'deep' | 'sparse' | 'unicode' | 'protoKey';

export type Spec =
  | { k: 'leaf'; t: LeafTag }
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'arr'; items: Spec[] }
  | { k: 'obj'; entries: [string, Spec][] }
  | { k: 'cycle'; entries: [string, Spec][]; array: boolean }
  | { k: 'toJSON'; inner: Spec }
  /** A value fast-check generated (`fc.anything`); shared by reference, which is fine for a value the SDK must never mutate. */
  | { k: 'raw'; v: unknown };

const BIG = 'x'.repeat(100 * 1024);

class Plain {
  x = 1;
  y = 'two';
}
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- an instance with no own properties is the case under test
class Empty {}
class BadDate extends Date {
  override getTime(): number {
    throw new Error('getTime');
  }
}

function boom(): never {
  throw new Error('trap');
}

function throwingHandler(): ProxyHandler<object> {
  return new Proxy({}, { get: () => boom });
}

function revoked(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function deepArray(): unknown {
  let v: unknown[] = [];
  for (let i = 0; i < 20_000; i++) v = [v];
  return v;
}

/** The value of one leaf tag, freshly built. */
export function leaf(t: LeafTag): unknown {
  switch (t) {
    case 'undefined': return undefined;
    case 'null': return null;
    case 'true': return true;
    case 'false': return false;
    case 'negzero': return -0;
    case 'nan': return NaN;
    case 'inf': return Infinity;
    case 'ninf': return -Infinity;
    case 'bigint': return 10n ** 30n;
    case 'symbol': return Symbol('s');
    case 'loneHigh': return '\ud800';
    case 'loneLow': return '\udc00';
    case 'loneMid': return 'a\ud83db';
    case 'big100k': return BIG;
    case 'emptyStr': return '';
    case 'padded': return '  Padded Name\t';
    case 'fn': return () => 1;
    case 'proxyThrow': return new Proxy({}, throwingHandler());
    case 'proxyThrowFn': return new Proxy(() => 1, throwingHandler());
    case 'proxyThrowArr': return new Proxy([], throwingHandler());
    case 'proxyRevoked': return revoked({});
    case 'proxyRevokedArr': return revoked([]);
    case 'getterThrow': return Object.defineProperty({}, 'g', { enumerable: true, get: boom });
    case 'toJSONThrow': return { toJSON: boom };
    case 'toJSONBig': return { toJSON: () => 10n };
    case 'toJSONCycle': {
      const o: Record<string, unknown> = {};
      o['toJSON'] = () => o;
      return o;
    }
    case 'map': return new Map([['a', 1]]);
    case 'set': return new Set([1]);
    case 'classInst': return new Plain();
    case 'classEmpty': return new Empty();
    case 'nullProto': return Object.assign(Object.create(null) as object, { a: 1 });
    case 'symbolKeys': return { [Symbol('k')]: 1, a: 2 };
    case 'typedArray': return new Uint8Array(3);
    case 'boxedStr': return new String('boxed');
    case 'boxedNum': return new Number(5);
    case 'regexp': return /x/g;
    case 'error': return new Error('e');
    case 'dateBad': return new BadDate(1_700_000_000_000);
    case 'dateInvalid': return new Date(NaN);
    case 'dateOk': return new Date(1_790_000_000_000);
    case 'deep': return deepArray();
    case 'sparse': return new Array<unknown>(100_000);
    case 'unicode': return 'é日本\u{1f600} ';
    case 'protoKey': return JSON.parse('{"__proto__":{"polluted":1},"a":1}') as unknown;
  }
}

function build(entries: [string, Spec][], target: Record<string, unknown>): void {
  for (const [key, value] of entries) {
    Object.defineProperty(target, key, { value: materialize(value), enumerable: true, writable: true, configurable: true });
  }
}

/** A fresh value for `spec`; calling it twice never shares an object. */
export function materialize(spec: Spec): unknown {
  switch (spec.k) {
    case 'leaf': return leaf(spec.t);
    case 'num': return spec.v;
    case 'str': return spec.v;
    case 'bool': return spec.v;
    case 'arr': return spec.items.map(materialize);
    case 'obj': {
      const o: Record<string, unknown> = {};
      build(spec.entries, o);
      return o;
    }
    case 'cycle': {
      if (spec.array) {
        const a: unknown[] = spec.entries.map(([, v]) => materialize(v));
        a.push(a);
        return a;
      }
      const o: Record<string, unknown> = {};
      build(spec.entries, o);
      o['self'] = o;
      return o;
    }
    case 'raw': return spec.v;
    case 'toJSON': {
      const inner = materialize(spec.inner);
      return { toJSON: () => inner };
    }
  }
}

export const PLAIN_LEAVES: LeafTag[] = ['undefined', 'null', 'true', 'false', 'emptyStr', 'padded', 'unicode'];
export const HOSTILE_LEAVES: LeafTag[] = [
  'negzero', 'nan', 'inf', 'ninf', 'bigint', 'symbol', 'loneHigh', 'loneLow', 'loneMid', 'big100k', 'fn',
  'proxyThrow', 'proxyThrowFn', 'proxyThrowArr', 'proxyRevoked', 'proxyRevokedArr', 'getterThrow', 'toJSONThrow',
  'toJSONBig', 'toJSONCycle', 'map', 'set', 'classInst', 'classEmpty', 'nullProto', 'symbolKeys', 'typedArray',
  'boxedStr', 'boxedNum', 'regexp', 'error', 'dateBad', 'dateInvalid', 'dateOk', 'deep', 'sparse', 'protoKey',
];

const leafTag = (tags: LeafTag[]): fc.Arbitrary<Spec> => fc.constantFrom(...tags).map((t): Spec => ({ k: 'leaf', t }));

/** Keys that matter to the SDK, next to arbitrary ones. */
export const keyArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom('a', 'b', 'value', 'currency', 'shahin_x', ' Shahin_Y', '__proto__', 'constructor', 'toJSON', '', 'é', 'a.b', 'A', 'x y') },
  { weight: 2, arbitrary: fc.string({ maxLength: 8 }) },
  { weight: 1, arbitrary: fc.constantFrom('\ud800', 'k\udc00') },
);

interface Tied {
  spec: Spec;
  arr: Spec;
  obj: Spec;
  cycle: Spec;
  toJSON: Spec;
}

const tied = fc.letrec<Tied>((looseTie) => {
  const tie = (name: keyof Tied): fc.Arbitrary<Spec> => looseTie(name) as fc.Arbitrary<Spec>;
  return {
  spec: fc.oneof(
    { maxDepth: 3, depthSize: 'small' },
    { weight: 7, arbitrary: leafTag(PLAIN_LEAVES) },
    { weight: 5, arbitrary: leafTag(HOSTILE_LEAVES) },
    { weight: 4, arbitrary: fc.double().map((v): Spec => ({ k: 'num', v })) },
    { weight: 3, arbitrary: fc.integer().map((v): Spec => ({ k: 'num', v })) },
    { weight: 4, arbitrary: fc.string({ maxLength: 12 }).map((v): Spec => ({ k: 'str', v })) },
    { weight: 2, arbitrary: fc.string({ unit: 'binary', maxLength: 6 }).map((v): Spec => ({ k: 'str', v })) },
    { weight: 1, arbitrary: fc.boolean().map((v): Spec => ({ k: 'bool', v })) },
    { weight: 3, arbitrary: tie('arr') },
    { weight: 4, arbitrary: tie('obj') },
    { weight: 1, arbitrary: tie('cycle') },
    { weight: 1, arbitrary: tie('toJSON') },
    {
      weight: 3,
      arbitrary: fc
        .anything({
          withBigInt: true, withDate: true, withMap: true, withSet: true, withObjectString: true,
          withNullPrototype: true, withTypedArray: true, withSparseArray: true, withBoxedValues: true,
        })
        .map((v): Spec => ({ k: 'raw', v })),
    },
  ),
  arr: fc.array(tie('spec'), { maxLength: 4 }).map((items): Spec => ({ k: 'arr', items })),
  obj: fc.array(fc.tuple(keyArb, tie('spec')), { maxLength: 5 }).map((entries): Spec => ({ k: 'obj', entries })),
  cycle: fc.tuple(fc.array(fc.tuple(keyArb, tie('spec')), { maxLength: 3 }), fc.boolean()).map(
    ([entries, array]): Spec => ({ k: 'cycle', entries, array }),
  ),
  toJSON: tie('spec').map((inner): Spec => ({ k: 'toJSON', inner })),
  };
});

/** Any value, plain or hostile. */
export const specArb: fc.Arbitrary<Spec> = tied.spec;

/** An object spec (props, traits, options): plain keys, any values. */
export const objSpecArb: fc.Arbitrary<Spec> = fc
  .array(fc.tuple(keyArb, specArb), { maxLength: 6 })
  .map((entries): Spec => ({ k: 'obj', entries }));

export const str = (v: string): Spec => ({ k: 'str', v });
export const num = (v: number): Spec => ({ k: 'num', v });
