#!/bin/sh
# Rebuilds policy-v4/src as chain/policy-v4.wasm was built (paths remapped, so
# any machine gives the same bytes) and says whether the bytes match.
set -eu
cd "$(dirname "$0")"
RUSTFLAGS="--remap-path-prefix=$HOME=/home --remap-path-prefix=$(dirname "$PWD")=/hearth" \
  cargo build --release --target wasm32-unknown-unknown
cmp target/wasm32-unknown-unknown/release/lease_policy.wasm ../chain/policy-v4.wasm
echo "chain/policy-v4.wasm is this build of policy-v4/src"
