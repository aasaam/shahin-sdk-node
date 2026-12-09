// Wire encoder and value-domain check (wire.md §9 "Body encoding", §7).
// JSON.stringify semantics with minimal escaping, plus a refusal of what the
// collector would reject or mangle: non-finite numbers, BigInt, cycles and
// lone surrogates. Failures are classified without
// looking at error message text, and encodeWire never throws.

/** @internal */
export type EncodeFailure = 'cycle' | 'bigint' | 'non_finite' | 'lone_surrogate' | 'throws';
/** @internal */
/**
 * `coerced` is present (true) when the value held a Map, a Set, or a non-plain
 * object with no own enumerable keys (a class instance, an Error, a RegExp):
 * JSON writes each as `{}`, so the caller's data did not reach the wire.
 */
export type EncodeResult = { ok: true; json: string; coerced?: true } | { ok: false; reason: EncodeFailure };

/** @internal */
/** True when `s` holds a UTF-16 surrogate that is not part of a valid pair. Node 18 has no isWellFormed. */
export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** @internal */
/** A non-array object whose prototype is `Object.prototype` or `null`. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * True for an object JSON silently writes as `{}` although it is not one: a Map
 * or a Set, or a non-array object of another prototype with no own enumerable
 * keys. A hostile object whose traps throw is simply not flagged.
 */
function isCoerced(v: object): boolean {
  try {
    if (v instanceof Map || v instanceof Set) return true;
    return !Array.isArray(v) && !isPlainObject(v) && Object.keys(v).length === 0;
  } catch {
    return false;
  }
}

/** @internal */
export function encodeWire(value: unknown): EncodeResult {
  let failure: EncodeFailure | undefined;
  // An object, not a local: the replacer writes it and TypeScript cannot see that.
  const seen = { coerced: false };
  const ancestors: unknown[] = [];

  // Records the first problem met and aborts the traversal.
  const fail = (reason: EncodeFailure): never => {
    failure ??= reason;
    throw new Error(reason);
  };

  function replacer(this: unknown, key: string, v: unknown): unknown {
    if (hasLoneSurrogate(key)) return fail('lone_surrogate');
    // JSON.stringify unwraps primitive wrapper objects after the replacer.
    const prim = v instanceof Number || v instanceof String || v instanceof Boolean || v instanceof BigInt ? v.valueOf() : v;
    switch (typeof prim) {
      case 'bigint':
        return fail('bigint');
      case 'number':
        if (!Number.isFinite(prim)) return fail('non_finite');
        return v;
      case 'string':
        if (hasLoneSurrogate(prim)) return fail('lone_surrogate');
        return v;
      case 'object': {
        if (prim === null) return v;
        // `this` is the holder of v: drop finished siblings, then v is a cycle iff it is an open ancestor.
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
        if (ancestors.includes(v)) return fail('cycle');
        ancestors.push(v);
        if (!seen.coerced && isCoerced(prim)) seen.coerced = true;
        return v;
      }
      default:
        return v;
    }
  }

  try {
    const json = JSON.stringify(value, replacer) as string | undefined;
    const text = (json ?? 'null').replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029'));
    return seen.coerced ? { ok: true, json: text, coerced: true } : { ok: true, json: text };
  } catch {
    return { ok: false, reason: failure ?? 'throws' };
  }
}
