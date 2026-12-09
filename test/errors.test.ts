import './support/trap';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ShahinConfigError, ShahinDropError } from '../src/errors';

test('ShahinConfigError names the field and is an Error', () => {
  const e = new ShahinConfigError('apiKey', 'must be 12 characters');
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'ShahinConfigError');
  assert.equal(e.field, 'apiKey');
  assert.equal(e.message, 'apiKey: must be 12 characters');
});

test('ShahinDropError carries the code and the verb', () => {
  const e = new ShahinDropError('invalid_name', 'track', 'name must be lower snake case');
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'ShahinDropError');
  assert.equal(e.code, 'invalid_name');
  assert.equal(e.verb, 'track');
  assert.equal(e.message, 'track: name must be lower snake case');
});
