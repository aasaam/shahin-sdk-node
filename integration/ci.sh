#!/bin/sh
# CI side of the integration run. The runner has no bind mounts into a
# docker-in-docker daemon, so squid and the collector run as processes in the
# job's node container instead of the compose services of the local run:
# Debian's squid and openssl are installed here (the apt versions float with
# bookworm point releases; the local run pins the ubuntu/squid image by
# digest). Same prepare.sh, squid.conf.in, run.sh and driver.mjs as the local
# run. Needs build/pack/*.tgz (the pack step's artifact).
set -eu
cd "$(dirname "$0")/.."
apt-get update -qq
apt-get install -y -qq --no-install-recommends openssl squid > /dev/null
squid -v | head -1
port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
rm -rf build/integration
integration/proxy/prepare.sh build/integration "$port"
squid -N -f build/integration/squid.conf &
squid_pid=$!
trap 'kill "$squid_pid" 2> /dev/null || true' EXIT
PROXY_URL="http://127.0.0.1:$port" integration/run.sh
