import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ScriptedResponse } from './fakes';

export interface Given {
  collectorUrl: string;
  apiKey: string;
  privateKey?: string;
  ingestKey?: string;
  now: number;
  random: number[];
  identity?: { deviceId?: string; userId?: string };
  client?: { ip?: string; userAgent?: string };
  maxRequestBytes?: number;
  /** backend-delivery only: the two SDK-chosen knobs every runner pins. */
  delivery?: { retryMaxAttempts: number; retryMaxDelayMs: number; maxInFlight?: number; settleOrder?: number[] };
  /** backend-delivery only: one entry per attempt, then 200. */
  responses?: ScriptedAttempt[];
}

/** A scripted answer plus the calls the host makes while that attempt is in flight. */
export interface ScriptedAttempt extends ScriptedResponse {
  during?: Call[];
}

export interface Call {
  verb: string;
  args?: Record<string, unknown>;
}

/** `wire.md` §9 Outcomes: the four request counts of one flush. */
export interface ExpectedFlush {
  sent: number;
  rejected: number;
  abandoned: number;
  pending: number;
}

export interface ExpectedRequest {
  method: string;
  url: { base: string; query: Record<string, string> };
  headers: Record<string, string>;
  body: unknown;
}

export interface Fixture {
  name: string;
  tier: string;
  description: string;
  given: Given;
  calls: Call[];
  expect: { requests: ExpectedRequest[]; collector: unknown[]; flushes?: ExpectedFlush[]; inFlight?: number[] };
}

/** Every `*.json` in `dir`, in file-name order. */
export function loadFixtures(dir: string): Fixture[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Fixture);
}

function mediaType(value: string): string {
  return (value.split(';')[0] ?? '').trim().toLowerCase();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// The collector decodes these as integers (wire.md §3a): a float is a defect
// even when it equals an integer by value.
function assertIntegerFields(body: unknown, where: string): void {
  if (!isRecord(body)) return;
  const check = (holder: Record<string, unknown>, key: string, path: string): void => {
    if (key in holder) assert.ok(Number.isSafeInteger(holder[key]), `${path} must be a safe integer`);
  };
  check(body, 'ts', `${where}: body.ts`);
  const ar = body['ar'];
  if (isRecord(ar)) check(ar, 'c_t', `${where}: body.ar.c_t`);
  const en = body['en'];
  if (Array.isArray(en)) {
    en.forEach((event: unknown, i) => {
      if (!isRecord(event)) return;
      check(event, 'ts', `${where}: body.en[${String(i)}].ts`);
      check(event, 'sq', `${where}: body.en[${String(i)}].sq`);
    });
  }
}

/**
 * Full equality (spec/README.md "Determinism rules"): the query as a map, listed
 * headers (`content-type` by media type), the body by deep JSON equality in
 * which `{}` is not `[]`. `ts`, `sq` and `c_t` must be integers.
 */
export function assertRequestsEqual(actual: readonly ExpectedRequest[], expected: readonly ExpectedRequest[]): void {
  assert.equal(actual.length, expected.length, `request count: got ${String(actual.length)}, want ${String(expected.length)}`);
  expected.forEach((want, i) => {
    const got = actual[i];
    assert.ok(got, `request ${String(i)} is missing`);
    const where = `request ${String(i)}`;
    assertIntegerFields(got.body, `${where} (actual)`);
    assertIntegerFields(want.body, `${where} (expected)`);
    assert.equal(got.method, want.method, `${where}: method`);
    assert.equal(got.url.base, want.url.base, `${where}: url base`);
    assert.deepStrictEqual(got.url.query, want.url.query, `${where}: query`);
    for (const [name, value] of Object.entries(want.headers)) {
      const have: string | undefined = got.headers[name.toLowerCase()];
      if (have === undefined) throw new assert.AssertionError({ message: `${where}: header ${name} is missing` });
      if (name.toLowerCase() === 'content-type') {
        assert.equal(mediaType(have), mediaType(value), `${where}: content-type`);
      } else {
        assert.equal(have, value, `${where}: header ${name}`);
      }
    }
    assert.deepStrictEqual(got.body, want.body, `${where}: body`);
  });
}
