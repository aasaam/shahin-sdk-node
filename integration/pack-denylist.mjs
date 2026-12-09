// Scans every file inside a directory (the unpacked tarball, or the exported
// mirror tree) against denylist.mjs, except what notScanned() names, and fails
// on any hit, so nothing published names a private path, host or process step.
// usage: node pack-denylist.mjs <unpacked package dir>
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { notScanned, scanText } from './denylist.mjs';

const root = process.argv[2];
const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((d) => d.isFile())
  .map((d) => relative(root, join(d.parentPath ?? d.path, d.name)).split('\\').join('/'))
  .filter((f) => !notScanned(f))
  .sort();
// A floor, so an empty or mis-pointed directory cannot pass by scanning nothing.
if (files.length < 30) {
  console.error(`pack-denylist: only ${files.length} files under ${root}`);
  process.exit(1);
}
const hits = files.flatMap((f) => scanText(f, readFileSync(join(root, f), 'utf8')));
if (hits.length > 0) {
  console.error(`pack-denylist: ${hits.length} private reference(s) in the tarball:\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`denylist: ${files.length} shipped files clean`);
