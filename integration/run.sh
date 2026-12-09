#!/bin/sh
# The node side of the integration run, from the package root inside a node
# container (locally through integration/proxy/compose.yml, in CI through integration/ci.sh). It
# installs build/pack/*.tgz into a clean customer project outside the package
# tree and runs driver.mjs against it. Needs PROXY_URL; the CA, the collector
# certificate and squid's access.log are in build/integration (prepare.sh).
set -eu
cd "$(dirname "$0")/.."
tgz=$(ls build/pack/*.tgz)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
integration/consumer/install.sh "$tgz" "$work" > /dev/null
cp integration/lifecycle/entry.cjs integration/lifecycle/entry.mjs integration/lifecycle/scenarios.cjs integration/proxy/send.mjs "$work/"
echo "== node $(node -v): $(basename "$tgz") installed in $work"
WORK=$work INTEGRATION_DIR=$(pwd)/build/integration node integration/driver.mjs
