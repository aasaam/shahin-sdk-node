import './support/trap';

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import type * as Sdk from '../src/index';
import { packageRoot } from './support/paths';

// esm/index.mjs re-exports the CommonJS build in dist/cjs (built by `npm run
// build`). These tests load both entry points the way a host does.
type Esm = typeof Sdk & { default: typeof Sdk };

const cjsPath = join(packageRoot, 'dist', 'cjs', 'index.js');
const esmUrl = pathToFileURL(join(packageRoot, 'esm', 'index.mjs')).href;
const cjs = createRequire(__filename)(cjsPath) as typeof Sdk;
const loadEsm = async (): Promise<Esm> => (await import(esmUrl)) as Esm;

test('the ESM wrapper exports exactly the CommonJS names (drift guard), plus default', async () => {
  const esm = await loadEsm();
  const names = Object.keys(esm).filter((k) => k !== 'default').sort();
  assert.deepEqual(names, Object.keys(cjs).sort());
  assert.equal(esm.default, cjs);
});

test('import and require give the same class and objects (no dual-package hazard)', async () => {
  const esm = await loadEsm();
  for (const name of Object.keys(cjs) as (keyof typeof Sdk)[]) assert.equal(esm[name], cjs[name], name);
  assert.throws(() => new esm.Shahin({ collectorUrl: 'x', apiKey: '000000000000', privateKey: 'k' }), cjs.ShahinConfigError);
});

test('a client from import and one from require are the same class with independent buffers', async () => {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const options = { collectorUrl: `http://127.0.0.1:${String(port)}/`, apiKey: '000000000000', privateKey: 'k', flushInterval: 0, flushAt: 0 };
  try {
    const esm = await loadEsm();
    const a = new esm.Shahin(options);
    const b = new cjs.Shahin(options);
    assert.ok(a instanceof cjs.Shahin);
    assert.ok(b instanceof esm.Shahin);
    a.track('from_import', {});
    a.track('from_import', {});
    b.track('from_require', {});
    assert.equal(a.stats().bufferedCalls, 2);
    assert.equal(b.stats().bufferedCalls, 1);
    assert.equal((await a.close()).sent, 1);
    assert.equal(b.stats().bufferedCalls, 1);
    assert.equal((await b.close()).sent, 1);
    const events = bodies.map((body) => (JSON.parse(body) as { en: { n: string }[] }).en.map((e) => e.n));
    assert.deepEqual(events, [['from_import', 'from_import'], ['from_require']]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
