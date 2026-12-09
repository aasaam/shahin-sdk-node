#!/bin/sh
# Writes a throwaway CA, a collector certificate for 127.0.0.1/localhost signed
# by it, and squid.conf for <port>, into <dir>. The CA key is deleted once the
# leaf is signed; nothing here is ever committed. Needs openssl (the squid
# image has it; CI installs it).
# usage: prepare.sh <dir> <port>
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
dir=$(cd "$1" && pwd)
port=$2
cd "$dir"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
  -subj '/CN=shahin-sdk-node integration CA' -keyout ca.key -out ca.pem \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign' 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj '/CN=localhost' -keyout leaf.key -out leaf.csr 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' > leaf.ext
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -sha256 \
  -extfile leaf.ext -out leaf.pem 2>/dev/null
rm -f ca.key ca.srl leaf.csr leaf.ext
sed -e "s#@PORT@#$port#g" -e "s#@DIR@#$dir#g" "$here/squid.conf.in" > squid.conf
: > access.log
# Squid started as root (CI) drops to its own user, which must write the logs.
chmod a+rwx "$dir"
chmod a+rw access.log
chmod a+r ca.pem leaf.pem leaf.key squid.conf
