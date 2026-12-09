#!/bin/sh
# Builds a clean customer project in <workdir> (outside the package tree, so
# nothing resolves from the SDK's own node_modules): the pinned consumer deps
# from the committed lockfile, then the SDK from <tarball> without touching the
# lockfile (the tarball's hash changes with every build).
# usage: install.sh <tarball> <workdir>
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tgz=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
work=$2
mkdir -p "$work/src"
cp "$here/package.json" "$here/package-lock.json" "$here/tsconfig.json" "$work/"
cp "$here/api.ts" "$work/src/use.cts"
cp "$here/api.ts" "$work/src/use.mts"
cp "$here/default.mts" "$work/src/default.mts"
cd "$work"
npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
npm install --no-save --ignore-scripts --no-audit --no-fund --loglevel=error "$tgz"
