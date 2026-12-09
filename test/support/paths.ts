import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function findPackageRoot(dir: string): string {
  if (existsSync(join(dir, 'package.json'))) return dir;
  const parent = dirname(dir);
  if (parent === dir) throw new Error('package.json not found above the test directory');
  return findPackageRoot(parent);
}

/** The package root, whether the tests run from build/ or from source. */
export const packageRoot = findPackageRoot(__dirname);

export const testdataDir = join(packageRoot, 'testdata');

/** The monorepo's spec/ directory; only present when the repo root is mounted. */
export const specDir = resolve(packageRoot, '..', '..', '..', '..', 'spec');
