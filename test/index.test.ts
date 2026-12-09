import './support/trap';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as sdk from '../src/index';

test('the public surface is exactly these runtime exports', () => {
  assert.deepEqual(Object.keys(sdk).sort(), ['DEFAULTS', 'Shahin', 'ShahinConfigError', 'ShahinDropError']);
});

test('every public export is usable', () => {
  assert.equal(typeof sdk.Shahin, 'function');
  assert.ok(new sdk.ShahinConfigError('apiKey', 'bad') instanceof Error);
  assert.equal(new sdk.ShahinDropError('closed', 'track', 'the client is closed').code, 'closed');
  assert.equal(sdk.DEFAULTS.flushAt, 100);
  assert.equal(Object.isFrozen(sdk.DEFAULTS), true);
});

test('the test seams are not exported', () => {
  assert.equal('createClient' in sdk, false);
  assert.equal('resolveConfig' in sdk, false);
});
