import './support/trap';

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { encodeWire } from '../src/encode';
import { collectorBytes } from '../src/measure';

function measure(value: unknown): number {
  const r = encodeWire(value);
  assert.ok(r.ok);
  return collectorBytes(r.json);
}

// wire.md §7 byte table. A string's measure includes its two quotes.
describe('collectorBytes: the wire.md §7 table', () => {
  test('plain ASCII is its length plus the quotes', () => {
    assert.equal(measure('abc'), 5);
  });

  test('"a<b": < costs 6, so 2 quotes + a + 6 + b', () => {
    assert.equal(measure('a<b'), 2 + 1 + 6 + 1);
  });

  test('<, > and & each cost 6', () => {
    assert.equal(measure('<'), 8);
    assert.equal(measure('>'), 8);
    assert.equal(measure('&'), 8);
    assert.equal(measure('<>&'), 20);
  });

  test('U+2028 and U+2029 are sent as 6-byte escapes and measured 6', () => {
    assert.equal(measure('\u2028'), 8);
    assert.equal(measure('\u2029'), 8);
  });

  test('\\n costs 2, \\u0001 costs 6, quote and backslash cost 2', () => {
    assert.equal(measure('\n'), 4);
    assert.equal(measure('\u0001'), 8);
    assert.equal(measure('"'), 4);
    assert.equal(measure('\\'), 4);
  });

  test('Persian text costs its UTF-8 length, / is not escaped', () => {
    const s = 'سلام دنیا';
    assert.equal(measure(s), Buffer.byteLength(s) + 2);
    assert.equal(measure('a/b'), 5);
  });

  test('an emoji costs 4 bytes', () => {
    assert.equal(measure('\u{1F600}'), 6);
  });
});

describe('collectorBytes: numbers', () => {
  test('-0 is sent as 0 and measures 1 byte, like the collector decodes it', () => {
    assert.equal(measure(0), 1);
    assert.equal(measure(-0), 1);
    assert.equal(measure([-0, -0]), '[0,0]'.length);
  });

  test('1e21 is 5 bytes (1e+21)', () => {
    assert.equal(measure(1e21), 5);
  });

  test('a bare json string is accepted', () => {
    assert.equal(collectorBytes('"a<b"'), 10);
  });
});
