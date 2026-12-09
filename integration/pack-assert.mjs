// Asserts what `npm pack --json` produced: the exact file list, the unpacked
// size budget and a manifest with no runtime dependency or install script.
// usage: node pack-assert.mjs <pack.json> <expected-files.txt>
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Budgets: packed < 60 kB; unpacked < 200 kB, which leaves room for
// the docs. The exact file list above is the guard against stray files.
const MAX_PACKED = 60_000;
const MAX_UNPACKED = 200_000;
const [packJson, expectedFiles] = process.argv.slice(2);
const [pack] = JSON.parse(readFileSync(packJson, 'utf8'));
const expected = readFileSync(expectedFiles, 'utf8').split('\n').filter((l) => l !== '');
const files = pack.files.map((f) => f.path).sort();

assert.deepEqual(files, [...expected].sort(), 'the tarball holds exactly integration/pack-files.txt');
assert.ok(pack.size < MAX_PACKED, `packed ${pack.size} B must stay under ${MAX_PACKED} B`);
assert.ok(pack.unpackedSize < MAX_UNPACKED, `unpacked ${pack.unpackedSize} B must stay under ${MAX_UNPACKED} B`);

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
  assert.ok(manifest[field] === undefined || Object.keys(manifest[field]).length === 0, `${field} must be absent or empty`);
}
for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
  assert.equal(manifest.scripts?.[hook], undefined, `no ${hook} script runs on a customer's machine`);
}

console.log(`pack: ${pack.filename}: ${files.length} files, ${pack.size} B packed (< ${MAX_PACKED}), ${pack.unpackedSize} B unpacked (< ${MAX_UNPACKED})`);
