// Call validation: pure checks the verbs run before anything is buffered
// (verbs.md track steps 1-6, identify, the group-map rule; wire.md 3a, 3c, 7).
// Each returns { ok: true, value } or { ok: false, code, detail }. `detail` is
// a short reason for the host's logger: it names keys and limits, and never
// echoes a caller value that could be a secret.

import type { DropCode } from './errors';
import { encodeWire, hasLoneSurrogate, isPlainObject } from './encode';
import { collectorBytes } from './measure';


/** @internal */
export type Check<T> = { ok: true; value: T } | { ok: false; code: DropCode; detail: string };

/** wire.md section 7 caps; the collector's `eventProps*` constants. */
const MAX_PROP_KEYS = 100;
const MAX_PROP_VALUE_BYTES = 1024;
const MAX_PROP_TOTAL_BYTES = 16 * 1024;
const MAX_USER_ID_BYTES = 256;
const MAX_GROUP_KEYS = 5;
const MAX_NAME_LENGTH = 40;

const EVENT_NAME = /^[a-z][a-z0-9_]*$/;
const GROUP_KEY = /^[a-z0-9_]{1,31}$/;
const RESERVED_PREFIX = 'shahin_';

function drop(code: DropCode, detail: string): { ok: false; code: DropCode; detail: string } {
  return { ok: false, code, detail };
}

// Go's unicode.IsSpace: ASCII \t \n \v \f \r and space, U+0085, U+00A0 and the
// White_Space code points above Latin-1. Unlike JS trim() it trims U+0085 and
// keeps U+FEFF. The collector trims with strings.TrimSpace, so every
// validation that mirrors a collector trim goes through this one function.
function isGoSpace(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0x85) return false;
  return (
    c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000
  );
}

/** @internal */
/** Go's strings.TrimSpace, in one linear scan from each end. */
export function goTrimSpace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isGoSpace(s.charCodeAt(start))) start++;
  while (end > start && isGoSpace(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
}

/** @internal */
/** Go's unicode.ToLower, code point by code point (JS toLowerCase differs on U+0130 and at a word-final sigma). */
export function goLower(s: string): string {
  let out = '';
  for (const ch of s) out += ch === '\u0130' ? 'i' : ch.toLowerCase();
  return out;
}


/** @internal */
/** The event-name rule: 1 to 40 characters matching ^[a-z][a-z0-9_]*$, not starting `shahin_`. */
export function checkEventName(name: unknown): Check<string> {
  if (typeof name !== 'string' || name.length === 0) return drop('invalid_name', 'event name must be a non-empty string');
  if (name.length > MAX_NAME_LENGTH) return drop('invalid_name', `event name is longer than ${String(MAX_NAME_LENGTH)} characters`);
  if (!EVENT_NAME.test(name)) return drop('invalid_name', 'event name must match ^[a-z][a-z0-9_]*$');
  if (name.startsWith(RESERVED_PREFIX)) return drop('invalid_name', `event names starting ${RESERVED_PREFIX} are reserved`);
  return { ok: true, value: name };
}

/** @internal */
/** A user id: non-blank, at most 256 UTF-8 bytes, sent as given (never trimmed). */
export function checkUserId(id: unknown): Check<string> {
  if (typeof id !== 'string' || goTrimSpace(id) === '') return drop('invalid_user_id', 'userId must be a non-blank string');
  if (Buffer.byteLength(id, 'utf8') > MAX_USER_ID_BYTES) {
    return drop('invalid_user_id', `userId is longer than ${String(MAX_USER_ID_BYTES)} bytes`);
  }
  // A lone surrogate cannot be sent: refuse it here so the builder never meets it.
  if (hasLoneSurrogate(id)) return drop('invalid_user_id', 'userId holds a lone surrogate');
  return { ok: true, value: id };
}

/** @internal */
/**
 * The group-map rule: at most 5 keys, each trimmed + lower-cased and
 * matching ^[a-z0-9_]{1,31}$, no two equal after that, each id a non-blank
 * string, trimmed, at most 256 UTF-8 bytes. Ends are trimmed only. One
 * violation rejects the whole map.
 */
export function checkGroups(map: unknown, opts: { exactlyOne: boolean }): Check<Record<string, string>> {
  try {
    return checkGroupsUnsafe(map, opts);
  } catch {
    return drop('invalid_groups', 'groups could not be read');
  }
}

function checkGroupsUnsafe(map: unknown, opts: { exactlyOne: boolean }): Check<Record<string, string>> {
  if (!isPlainObject(map)) return drop('invalid_groups', 'groups must be an object');
  const keys = Object.keys(map);
  if (opts.exactlyOne ? keys.length !== 1 : keys.length > MAX_GROUP_KEYS) {
    return drop('invalid_groups', opts.exactlyOne ? 'exactly one group is required' : `at most ${String(MAX_GROUP_KEYS)} groups are allowed`);
  }
  const out: Record<string, string> = {};
  for (const raw of keys) {
    const key = goLower(goTrimSpace(raw));
    if (!GROUP_KEY.test(key)) return drop('invalid_groups', 'a group type must match ^[a-z0-9_]{1,31}$');
    if (Object.hasOwn(out, key)) return drop('invalid_groups', `group type "${key}" appears twice after lower-casing`);
    const id = map[raw];
    if (typeof id !== 'string' || goTrimSpace(id) === '') return drop('invalid_groups', `group "${key}" needs a non-blank string id`);
    const trimmed = goTrimSpace(id);
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_USER_ID_BYTES) {
      return drop('invalid_groups', `group "${key}" id is longer than ${String(MAX_USER_ID_BYTES)} bytes`);
    }
    if (hasLoneSurrogate(trimmed)) return drop('invalid_groups', `group "${key}" id holds a lone surrogate`);
    Object.defineProperty(out, key, { value: trimmed, enumerable: true, writable: true, configurable: true });
  }
  return { ok: true, value: out };
}

/** @internal */
export interface CheckedProps {
  /**
   * The compact JSON of the `pr` object the request carries (lifted and
   * reserved keys removed), produced by encodeWire. Frozen text, never live
   * references: a caller who mutates its object afterwards changes nothing.
   */
  prJson: string;
  /** Sum of the collector measure of every remaining value (key bytes are not counted). */
  prBytes: number;
  v?: number;
  cur?: string;
  /** Original names of the `shahin_*` keys that were dropped; safe to log. */
  reservedDropped: string[];
  /** Names of the props whose value held a Map, a Set or an empty class instance, sent as `{}`; safe to log. */
  coercedKeys: string[];
  /** What `props` itself was when it was sent as `{}` with a warning: an array, a Map, a Set, or a toJSON giving no object. */
  coercedProps?: 'array' | 'map' | 'set' | 'toJSON';
}

/** What JSON reads from the top-level `props`: nothing, an object to take keys from, or a value JSON would not write as an object. */
type TopLevel = { kind: 'none' } | { kind: 'object'; value: object } | { kind: 'coerced'; what: NonNullable<CheckedProps['coercedProps']> };

/**
 * The top-level `props` read the way `JSON.stringify` reads a value: `toJSON`
 * first when it has one (called once, with the key `''`), then any object's own
 * enumerable string keys, whatever its prototype. Not an object at all (including
 * `undefined` and `null`): nothing, which is `{}` (verbs.md track step 2).
 */
function readTopLevel(props: unknown): TopLevel {
  if (typeof props !== 'object' || props === null) return { kind: 'none' };
  let v: unknown = props;
  const toJSON = (props as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') {
    v = (toJSON as (this: unknown, key: string) => unknown).call(props, '');
    if (typeof v !== 'object' || v === null) return { kind: 'coerced', what: 'toJSON' };
  }
  if (Array.isArray(v)) return { kind: 'coerced', what: 'array' };
  if (v instanceof Map) return { kind: 'coerced', what: 'map' };
  if (v instanceof Set) return { kind: 'coerced', what: 'set' };
  return { kind: 'object', value: v as object };
}

/** @internal */
/**
 * The `track` props checks with the collector's caps. `props` is read as JSON
 * reads it (`readTopLevel`): a non-object is {}; an array, a Map, a Set or a
 * toJSON giving no object is {} and reported in `coercedProps`. `shahin_*` keys
 * (normalized: trim + lower-case) are dropped first and the call goes on.
 * `value` and `currency` are lifted when they
 * qualify and removed in every case; neither counts toward the caps. Each value
 * is walked once, by encodeWire; the caller's object is never touched again
 * after this returns, and never mutated. Never throws.
 */
export function checkProps(props: unknown): Check<CheckedProps> {
  try {
    return checkPropsUnsafe(props);
  } catch {
    return drop('unencodable', 'props could not be read');
  }
}

function checkPropsUnsafe(props: unknown): Check<CheckedProps> {
  const result: CheckedProps = { prJson: '{}', prBytes: 0, reservedDropped: [], coercedKeys: [] };
  const top = readTopLevel(props);
  if (top.kind === 'none') return { ok: true, value: result };
  if (top.kind === 'coerced') {
    result.coercedProps = top.what;
    return { ok: true, value: result };
  }
  const obj = top.value as Readonly<Record<string, unknown>>;

  const seen = new Set<string>();
  const parts: string[] = [];
  let total = 0;
  for (const key of Object.keys(obj)) {
    const normalized = goLower(goTrimSpace(key));
    if (normalized.startsWith(RESERVED_PREFIX)) {
      result.reservedDropped.push(key);
      continue;
    }
    const value = obj[key];
    if (key === 'value') {
      if (typeof value === 'number' && Number.isFinite(value)) result.v = value;
      continue;
    }
    if (key === 'currency') {
      if (typeof value === 'string' && goTrimSpace(value) !== '') {
        if (hasLoneSurrogate(value)) return drop('unencodable', 'currency holds a lone surrogate');
        result.cur = value;
      }
      continue;
    }
    // JSON.stringify omits these, so the collector never sees the key.
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;

    if (seen.has(normalized)) return drop('invalid_props', `prop key "${normalized}" appears twice after trim and lower-casing`);
    seen.add(normalized);
    if (seen.size > MAX_PROP_KEYS) return drop('props_too_large', `more than ${String(MAX_PROP_KEYS)} prop keys`);

    const encKey = encodeWire(key);
    if (!encKey.ok) return drop('unencodable', `a prop key cannot be encoded as JSON (${encKey.reason})`);
    const enc = encodeWire(value);
    if (!enc.ok) return drop('unencodable', `prop "${key}" cannot be encoded as JSON (${enc.reason})`);
    if (enc.coerced === true) result.coercedKeys.push(key);
    const bytes = collectorBytes(enc.json);
    if (bytes > MAX_PROP_VALUE_BYTES) {
      return drop('props_too_large', `prop "${key}" is over ${String(MAX_PROP_VALUE_BYTES)} bytes`);
    }
    total += bytes;
    if (total > MAX_PROP_TOTAL_BYTES) {
      return drop('props_too_large', `prop values total over ${String(MAX_PROP_TOTAL_BYTES)} bytes`);
    }
    parts.push(`${encKey.json}:${enc.json}`);
  }
  result.prJson = `{${parts.join(',')}}`;
  result.prBytes = total;
  return { ok: true, value: result };
}

/** @internal */
/**
 * The `time` option: `undefined` and `null` are not given; otherwise an integer (any sign, zero
 * included) or a valid Date, as epoch ms. The wire
 * carries a JSON integer, so a number outside the safe-integer
 * range, which JSON.stringify would write in exponent form, is refused.
 */
export function checkTime(t: unknown): Check<number | undefined> {
  try {
    if (t === undefined || t === null) return { ok: true, value: undefined };
    if (t instanceof Date) {
      const ms = t.getTime();
      return Number.isNaN(ms) ? drop('invalid_time', 'time is an invalid Date') : { ok: true, value: ms + 0 };
    }
    if (typeof t === 'number' && Number.isSafeInteger(t)) return { ok: true, value: t + 0 };
    return drop('invalid_time', 'time must be an integer epoch-ms number or a valid Date');
  } catch {
    return drop('invalid_time', 'time could not be read');
  }
}
