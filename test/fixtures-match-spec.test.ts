import './support/trap';

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { specDir, testdataDir } from './support/paths';

// testdata/ mirrors spec/: fixtures/backend/*.json, fixtures/backend-delivery/*.json and trait-ops-vectors.json.
const COPIED_DIRS = ['fixtures/backend', 'fixtures/backend-delivery'];
const COPIED_FILES = ['trait-ops-vectors.json'];

function jsonIn(root: string, dir: string): string[] {
  const full = join(root, dir);
  return existsSync(full) ? readdirSync(full).filter((f) => f.endsWith('.json')).sort().map((f) => `${dir}/${f}`) : [];
}

const expected = [...COPIED_DIRS.flatMap((d) => jsonIn(specDir, d)), ...COPIED_FILES].sort();

// Mandatory in the monorepo (compose sets SHAHIN_MONOREPO=1); a published copy has no spec/ beside it.
const monorepo = process.env['SHAHIN_MONOREPO'] === '1';

test('testdata is a byte-equal copy of spec/ (copy it again after a spec change)', { skip: !monorepo }, () => {
  assert.ok(existsSync(specDir), `SHAHIN_MONOREPO=1 but ${specDir} does not exist`);
  const present = [...COPIED_DIRS.flatMap((d) => jsonIn(testdataDir, d)), ...COPIED_FILES.filter((f) => existsSync(join(testdataDir, f)))].sort();
  assert.deepEqual(present, expected, 'testdata/ and spec/ list different files');
  for (const rel of expected) {
    assert.ok(readFileSync(join(testdataDir, rel)).equals(readFileSync(join(specDir, rel))), `${rel} differs from spec/${rel}`);
  }
});
