#!/usr/bin/env bash
# Build and install the OpenSSL 3.5.9 FIPS provider (CMVP certificate #5586)
# and write an OpenSSL config that makes Node.js load it.
#
# Follows section 11.1 of the module's Security Policy: build from the
# published 3.5.9 source with `./Configure enable-fips` and run
# `make install_fips`, which runs `openssl fipsinstall` and writes
# fipsmodule.cnf (the module checksum and self-test status). The source
# tarball is verified against a pinned SHA-256 before it is built.
#
# Usage: scripts/build-fips-provider.sh <install-prefix> [source-tarball]
#   install-prefix  directory to install into (created if missing)
#   source-tarball  optional pre-downloaded openssl-3.5.9.tar.gz (offline builds)
#
# Prints the OPENSSL_CONF and OPENSSL_MODULES values to export.
# See docs/compliance/FIPS.md.
set -euo pipefail

VERSION="3.5.9"
SHA256="603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a"
URL="https://www.openssl.org/source/openssl-${VERSION}.tar.gz"

PREFIX="${1:?usage: $0 <install-prefix> [source-tarball]}"
mkdir -p "$PREFIX"
PREFIX="$(cd "$PREFIX" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

TARBALL="${2:-$WORK/openssl-${VERSION}.tar.gz}"
if [ -z "${2:-}" ]; then
  curl -fsSL -o "$TARBALL" "$URL"
fi
echo "${SHA256}  ${TARBALL}" | sha256sum -c -

mkdir "$WORK/src"
tar -xzf "$TARBALL" -C "$WORK/src" --strip-components=1
cd "$WORK/src"
./Configure enable-fips --prefix="$PREFIX" --openssldir="$PREFIX/ssl" >/dev/null
make -j"$(nproc)" >/dev/null
make install_fips >/dev/null

MODULES_DIR="$(dirname "$(find "$PREFIX" -name fips.so -path '*ossl-modules*' | head -n1)")"
FIPS_CNF="$PREFIX/ssl/fipsmodule.cnf"
test -f "$MODULES_DIR/fips.so"
test -f "$FIPS_CNF"

# Node.js config (layout from the Node.js "FIPS mode" documentation): load
# the FIPS provider and the base provider (encoders/decoders only, no
# algorithms) and make fips=yes the default property query.
NODE_CNF="$PREFIX/ssl/nodejs-fips.cnf"
cat > "$NODE_CNF" <<EOF
nodejs_conf = nodejs_init

.include ${FIPS_CNF}

[nodejs_init]
providers = provider_sect
alg_section = algorithm_sect

[provider_sect]
fips = fips_sect
base = base_sect

[base_sect]
activate = 1

[algorithm_sect]
default_properties = fips=yes
EOF

echo "OPENSSL_CONF=${NODE_CNF}"
echo "OPENSSL_MODULES=${MODULES_DIR}"
