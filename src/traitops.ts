// Trait operators (wire.md 4a): the port of the collector's traitOpsCanonical
// and the builder that turns `traits` + `ops` into the wire `tr` / `op`.
// The rules run on the JSON as sent: the caller's value is walked once, by
// encodeWire; its output is decoded and that decoded copy is what is checked
// and what is returned, as frozen text (never live references). Never throws.

import { encodeWire, isPlainObject } from './encode';
import { collectorBytes } from './measure';
import { goLower, goTrimSpace } from './validate';

/** @internal */
export type BuildTraitsResult =
  | { ok: true; trJson?: string; opJson?: string }
  | { ok: false; code: 'invalid_traits' | 'invalid_ops'; detail: string };

/** wire.md 4a caps; the collector's constants. */
const MAX_PATH_BYTES = 256;
const MAX_PATHS = 100;
const MAX_VALUE_BYTES = 1024;
const MAX_TOTAL_BYTES = 16 * 1024;
const MAX_LEAVES = 1000;

const OPERATORS = ['setOnce', 'add', 'append', 'union', 'remove', 'unset'];
const LIST_OPERATORS = ['append', 'union', 'remove'];

/** @internal */
/** A trait path, normalised: each dot-segment Go-trimmed and lower-cased. */
export function normalisePath(path: string): string {
  return path
    .split('.')
    .map((segment) => goLower(goTrimSpace(segment)))
    .join('.');
}

/** An internal control-flow signal: the rule broken, in the collector's words. */
class Refusal extends Error {}

function refuse(detail: string): never {
  throw new Refusal(detail);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isScalar(v: unknown): boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

interface State {
  /** Written paths (normalised) and every proper ancestor of one: the one-path rule. */
  paths: Set<string>;
  ancestors: Set<string>;
  written: number;
  bytes: number;
  leaves: number;
}

/** The byte measure of one value as sent (wire.md 7). Values here were decoded from our own encoding. */
function measure(v: unknown): number {
  const enc = encodeWire(v);
  return enc.ok ? collectorBytes(enc.json) : refuse('trait value cannot be encoded as JSON');
}

/** A key or path rule check; returns the full normalised path under `parent`. */
function checkKey(raw: string, parent: string): { key: string; full: string } {
  const key = normalisePath(raw);
  if (key === '') refuse('empty trait key');
  if (key.split('.').includes('')) refuse('trait path has an empty segment');
  const full = parent === '' ? key : `${parent}.${key}`;
  if (full.startsWith('$')) refuse('trait path starts with the reserved $');
  if (Buffer.byteLength(full, 'utf8') > MAX_PATH_BYTES) refuse(`trait path over ${String(MAX_PATH_BYTES)} bytes`);
  return { key, full };
}

/** Counts a written path against the one-path rule and the caps. */
function write(st: State, path: string, bytes: number): void {
  if (st.paths.has(path) || st.ancestors.has(path)) refuse('path conflict');
  const segments = path.split('.');
  for (let i = 1; i < segments.length; i++) {
    if (st.paths.has(segments.slice(0, i).join('.'))) refuse('path conflict');
  }
  st.paths.add(path);
  for (let i = 1; i < segments.length; i++) st.ancestors.add(segments.slice(0, i).join('.'));
  st.written++;
  if (st.written > MAX_PATHS) refuse(`more than ${String(MAX_PATHS)} trait paths`);
  if (bytes > MAX_VALUE_BYTES) refuse('trait value over 1KB');
  st.bytes += bytes;
  if (st.bytes > MAX_TOTAL_BYTES) refuse('traits over 16KB total');
}

/** `tr` and each `setOnce` value: a key map whose leaves are the written paths. */
function walkMap(map: Record<string, unknown>, parent: string, st: State): void {
  const seen = new Set<string>();
  for (const [raw, value] of Object.entries(map)) {
    const { key, full } = checkKey(raw, parent);
    if (seen.has(key)) refuse('duplicate trait key after normalization');
    seen.add(key);
    walkValue(value, full, st);
  }
}

function walkValue(value: unknown, path: string, st: State): void {
  if (isObject(value) && Object.keys(value).length > 0) {
    walkMap(value, path, st);
    return;
  }
  st.leaves++;
  if (st.leaves > MAX_LEAVES) refuse(`more than ${String(MAX_LEAVES)} trait leaves`);
  // A null or {} leaf is dropped by the collector: no cap, no path.
  if (value === null || isObject(value)) return;
  write(st, path, measure(value));
}

function nonEmptyObject(name: string, v: unknown): Record<string, unknown> {
  if (!isObject(v) || Object.keys(v).length === 0) refuse(`${name} must be a non-empty object`);
  return v;
}

function checkUnset(v: unknown, st: State): void {
  if (!Array.isArray(v) || v.length === 0) refuse('unset must be a non-empty array of paths');
  const list = v as unknown[];
  if (list.length > MAX_PATHS) refuse(`more than ${String(MAX_PATHS)} trait paths`);
  for (const p of list) {
    if (typeof p !== 'string') refuse('unset holds a non-string path');
    write(st, checkKey(p, '').full, 0);
  }
}

function checkOperand(name: string, v: unknown): number {
  if (name === 'add') {
    if (typeof v !== 'number') refuse('add operand is not a number');
    return measure(v);
  }
  if (isScalar(v)) return measure(v);
  if (!Array.isArray(v) || v.length === 0) refuse('operand is not a scalar or a non-empty array of scalars');
  if (!(v as unknown[]).every(isScalar)) refuse('operand array holds a non-scalar');
  return measure(v);
}

function checkOps(op: Record<string, unknown>, st: State): void {
  for (const [name, value] of Object.entries(op)) {
    if (!OPERATORS.includes(name)) refuse('unknown trait operator');
    if (name === 'unset') {
      checkUnset(value, st);
    } else if (name === 'setOnce') {
      walkMap(nonEmptyObject(name, value), '', st);
    } else {
      const map = nonEmptyObject(name, value);
      if (Object.keys(map).length > MAX_PATHS) refuse(`more than ${String(MAX_PATHS)} trait paths`);
      for (const [raw, operand] of Object.entries(map)) {
        const { full } = checkKey(raw, '');
        write(st, full, checkOperand(name, operand));
      }
    }
  }
}

/** Encodes once and decodes the result: the JSON as sent, never the caller's object. */
function toSent(what: string, v: unknown): { json: string; value: Record<string, unknown> } {
  if (!isPlainObject(v)) refuse(`${what} must be a plain object`);
  const enc = encodeWire(v);
  if (!enc.ok) return refuse(`${what} cannot be encoded as JSON (${enc.reason})`);
  const value = JSON.parse(enc.json) as unknown;
  if (!isObject(value)) return refuse(`${what} must encode to a JSON object`);
  return { json: enc.json, value };
}

/** The `op` text: list operands are sent as arrays, everything else as given. */
function composeOps(op: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(op)) {
    let text: string;
    if (LIST_OPERATORS.includes(name)) {
      const entries: string[] = [];
      for (const [path, operand] of Object.entries(value as Record<string, unknown>)) {
        entries.push(`${wire(path)}:${wire(Array.isArray(operand) ? operand : [operand])}`);
      }
      text = `{${entries.join(',')}}`;
    } else {
      text = wire(value);
    }
    parts.push(`${wire(name)}:${text}`);
  }
  return `{${parts.join(',')}}`;
}

function wire(v: unknown): string {
  const enc = encodeWire(v);
  return enc.ok ? enc.json : refuse(`value cannot be encoded as JSON (${enc.reason})`);
}

/**
 * A `null` or `undefined` known operator means that operator is absent.
 * Any other key is left for the checks, so `{ bogus: null }` is still an
 * unknown operator. (An `undefined` value of any key is omitted by JSON as sent.)
 */
function withoutNullOperators(ops: unknown): unknown {
  if (!isPlainObject(ops)) return ops;
  return Object.fromEntries(Object.entries(ops).filter(([k, v]) => !(OPERATORS.includes(k) && (v === undefined || v === null))));
}

function given(v: unknown): boolean {
  return v !== undefined && v !== null;
}

/** @internal */
/**
 * Checks `traits` and `ops` against every rule of the collector's trait check and builds the
 * wire `tr` / `op` as frozen JSON text. `undefined`, `null` and `{}` (or an
 * object that encodes to `{}`) mean not given. Keys and paths are sent as
 * given; each append/union/remove scalar operand is sent as a one-element
 * array. A violation is `invalid_traits` / `invalid_ops` (the side being read
 * when it was found), and `detail` carries the collector's reason.
 */
export function buildTraits(traits: unknown, ops: unknown): BuildTraitsResult {
  const result: { ok: true; trJson?: string; opJson?: string } = { ok: true };
  const st: State = { paths: new Set(), ancestors: new Set(), written: 0, bytes: 0, leaves: 0 };
  let side: 'invalid_traits' | 'invalid_ops' = 'invalid_traits';
  try {
    if (given(traits)) {
      const sent = toSent('traits', traits);
      if (sent.json !== '{}') {
        walkMap(sent.value, '', st);
        result.trJson = sent.json;
      }
    }
    side = 'invalid_ops';
    if (given(ops)) {
      const sent = toSent('ops', withoutNullOperators(ops));
      if (sent.json !== '{}') {
        checkOps(sent.value, st);
        result.opJson = composeOps(sent.value);
      }
    }
    return result;
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, code: side, detail: e.message };
    return { ok: false, code: side, detail: `${side === 'invalid_traits' ? 'traits' : 'ops'} could not be read` };
  }
}
