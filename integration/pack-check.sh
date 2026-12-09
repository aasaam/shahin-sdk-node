#!/bin/sh
# The package gates on the packed tarball, run on node24 from the package root
# with the dev tools installed (`npm ci`):
#   build clean   a stray file in dist/ before the build must not ship;
#   npm pack      the exact file list, packed < 60 kB and unpacked < 200 kB,
#                 no runtime deps;
#   denylist      no shipped file names a private path, host or process step
#                 (integration/denylist.mjs);
#   publint --strict and attw (node10, node16-cjs, node16-esm, bundler);
#   a strict consumer (tsc --strict --exactOptionalPropertyTypes) that imports
#   the installed tarball through both "require" and "import".
# The tarball is left in build/pack/ for the integration run.
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist/cjs
echo 'stale output of an old build' > dist/cjs/stale-from-an-old-build.js
npm run --silent build
test ! -e dist/cjs/stale-from-an-old-build.js || { echo 'pack-check: the build left a stale dist/ file' >&2; exit 1; }

out=build/pack
mkdir -p "$out"
npm pack --json --pack-destination "$out" > "$out/pack.json"
tgz="$out/$(node -p "require('./$out/pack.json')[0].filename")"
node integration/pack-assert.mjs "$out/pack.json" integration/pack-files.txt

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/unpacked"
tar -xzf "$tgz" -C "$work/unpacked"
node integration/pack-denylist.mjs "$work/unpacked/package"

npx --no-install publint --strict
npx --no-install attw "$tgz"

mkdir "$work/consumer"
integration/consumer/install.sh "$tgz" "$work/consumer" > /dev/null
(cd "$work/consumer" && npx --no-install tsc -p . --strict --exactOptionalPropertyTypes --noEmit)
echo "consumer: tsc --strict --exactOptionalPropertyTypes clean for src/use.cts (require), src/use.mts and src/default.mts (import)"
