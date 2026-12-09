import './support/trap';

import assert from 'node:assert/strict';
import { randomFillSync } from 'node:crypto';
import { describe, test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { checkCallerEventId, newEventId } from '../src/eventid';
import { randomCursor } from './support/fakes';

const V7 = '01a0c450-6c00-7122-b344-5566778899aa';

describe('newEventId (event-id.md algorithm and worked examples)', () => {
  test('example 1, byte-exact', () => {
    const rnd = randomCursor([17, 34, 51, 68, 85, 102, 119, 136, 153, 170]);
    assert.equal(newEventId(1790000000000, rnd.random), V7);
    rnd.assertConsumed();
  });

  test('example 2 (nibble/variant masking, zero-padding), byte-exact', () => {
    const rnd = randomCursor([255, 0, 255, 16, 15, 1, 0, 128, 127, 9]);
    assert.equal(newEventId(1790000123456, rnd.random), '01a0c452-4e40-7f00-bf10-0f0100807f09');
    rnd.assertConsumed();
  });

  test('derived-id table rows reproduce from their r and t', () => {
    const hex = (h: string) => () => Uint8Array.from(Buffer.from(h, 'hex'));
    assert.equal(newEventId(1790000000000, hex('05d4bb47c8d2aacc580f')), '01a0c450-6c00-75d4-bb47-c8d2aacc580f');
    assert.equal(newEventId(1790000000000, hex('df61f7f24473d45e7581')), '01a0c450-6c00-7f61-b7f2-4473d45e7581');
    assert.equal(newEventId(1790000000123, hex('26c290565e11c5c71a9e')), '01a0c450-6c7b-76c2-9056-5e11c5c71a9e');
  });

  test('draws exactly ten bytes, once, and never reads the clock', () => {
    const asked: number[] = [];
    newEventId(1, (n) => {
      asked.push(n);
      return new Uint8Array(n);
    });
    assert.deepEqual(asked, [10]);
  });

  test('is lower-case 8-4-4-4-12 with version 7 and an RFC 4122 variant for every byte value', () => {
    for (let v = 0; v < 256; v++) {
      const id = newEventId(0, () => new Uint8Array(10).fill(v));
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  test('timestamp: zero and the 48-bit maximum', () => {
    const z = () => new Uint8Array(10);
    assert.equal(newEventId(0, z), '00000000-0000-7000-8000-000000000000');
    assert.equal(newEventId(2 ** 48 - 1, z), 'ffffffff-ffff-7000-8000-000000000000');
  });

  test('timestamp bytes above 2^32 are not truncated by 32-bit bit operations', () => {
    assert.equal(newEventId(2 ** 32, () => new Uint8Array(10)).slice(0, 13), '00010000-0000');
  });

  test('out-of-range now is not clamped (spec is silent): it wraps modulo 2^48 and never throws', () => {
    const z = () => new Uint8Array(10);
    assert.equal(newEventId(2 ** 48, z), newEventId(0, z));
    assert.equal(newEventId(2 ** 48 + 5, z), newEventId(5, z));
    assert.equal(newEventId(-1, z), newEventId(2 ** 48 - 1, z));
  });

  test('an id is one flat string: 10,000 retained ids cost well under 200 bytes each', () => {
    // A buffered call keeps its id until it is sent. Built by repeated `+=`, the
    // id is a chain of concatenation nodes, about 750 bytes; flat, about 64.
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const n = 10_000;
    const random = (k: number): Uint8Array => randomFillSync(new Uint8Array(k));
    const ids = new Array<string>(n);
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < n; i++) ids[i] = newEventId(1_790_000_000_000 + i, random);
    gc();
    const perId = (process.memoryUsage().heapUsed - before) / n;
    assert.equal(ids.length, n);
    assert.ok(perId < 200, `${perId.toFixed(0)} bytes per retained id`);
  });
});

describe('checkCallerEventId (event-id.md "Caller ids")', () => {
  test('accepts a UUIDv7 and returns it unchanged when already lower-case', () => {
    assert.deepEqual(checkCallerEventId(V7), { ok: true, id: V7 });
  });

  test('accepts upper and mixed case and lower-cases it', () => {
    assert.deepEqual(checkCallerEventId(V7.toUpperCase()), { ok: true, id: V7 });
    assert.deepEqual(checkCallerEventId('01A0c450-6C00-7122-B344-5566778899Aa'), { ok: true, id: V7 });
  });

  test('variant nibble: 8 9 a b in either case accepted; 0 7 c f rejected', () => {
    for (const v of ['8', '9', 'a', 'b', 'A', 'B']) {
      assert.equal(checkCallerEventId(`01a0c450-6c00-7122-${v}344-5566778899aa`).ok, true, v);
    }
    for (const v of ['0', '7', 'c', 'f', 'C', 'F']) {
      assert.equal(checkCallerEventId(`01a0c450-6c00-7122-${v}344-5566778899aa`).ok, false, v);
    }
  });

  test('version nibble must be 7', () => {
    for (const v of ['0', '1', '4', '6', '8', 'f']) {
      assert.equal(checkCallerEventId(`01a0c450-6c00-${v}122-b344-5566778899aa`).ok, false, v);
    }
  });

  test('length 35 and 37 rejected, 36 accepted', () => {
    assert.equal(checkCallerEventId(V7.slice(1)).ok, false);
    assert.equal(checkCallerEventId(V7 + '0').ok, false);
    assert.equal(checkCallerEventId('0' + V7).ok, false);
    assert.equal(checkCallerEventId(V7).ok, true);
  });

  test('a dash in the wrong place, or missing, is rejected (each offset)', () => {
    for (const at of [8, 13, 18, 23]) {
      const missing = V7.slice(0, at) + '0' + V7.slice(at + 1);
      assert.equal(checkCallerEventId(missing).ok, false, `no dash at ${String(at)}`);
    }
    assert.equal(checkCallerEventId('01a0c450-6c000122-b344-5566778899aa'.replace('0122', '-122')).ok, false);
    assert.equal(checkCallerEventId('01a0c4506-c00-7122-b344-5566778899aa').ok, false);
  });

  test('a non-hex character in each group is rejected', () => {
    // offsets inside each of the five groups, avoiding the version/variant nibbles
    for (const at of [0, 7, 9, 12, 15, 17, 20, 22, 24, 35]) {
      const bad = V7.slice(0, at) + 'g' + V7.slice(at + 1);
      assert.equal(checkCallerEventId(bad).ok, false, `g at ${String(at)}`);
    }
  });

  test('a non-hex character replacing the version or variant nibble is rejected', () => {
    assert.equal(checkCallerEventId('01a0c450-6c00-g122-b344-5566778899aa').ok, false);
    assert.equal(checkCallerEventId('01a0c450-6c00-7122-g344-5566778899aa').ok, false);
  });

  test('nil UUID, braces, urn prefix, bare hex, trailing newline, whitespace, empty are rejected', () => {
    for (const bad of [
      '00000000-0000-0000-0000-000000000000',
      `{${V7}}`,
      `urn:uuid:${V7}`,
      V7.replaceAll('-', ''),
      `${V7}\n`,
      ` ${V7}`,
      `${V7} `,
      '',
    ]) {
      assert.equal(checkCallerEventId(bad).ok, false, JSON.stringify(bad));
    }
  });

  test('non-hex Unicode that lower-cases into hex is rejected (no case-fold surprises)', () => {
    // U+212A KELVIN SIGN lower-cases to ASCII "k", not hex; U+0130 to "i̇". Neither may pass.
    assert.equal(checkCallerEventId('01a0c450-6c00-7122-b344-5566778899aK').ok, false);
    assert.equal(checkCallerEventId('01a0c450-6c00-7122-b344-5566778899aİ').ok, false);
  });

  test('non-strings never throw and are rejected', () => {
    const throwing = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
        has() {
          throw new Error('trap');
        },
        getPrototypeOf() {
          throw new Error('trap');
        },
      },
    );
    for (const bad of [undefined, null, 0, 1n, true, {}, [], [V7], Symbol('x'), () => V7, new String(V7), throwing]) {
      assert.deepEqual(checkCallerEventId(bad), { ok: false });
    }
  });

  test('draws nothing (it takes no random source at all)', () => {
    assert.equal(checkCallerEventId.length, 1);
  });
});
