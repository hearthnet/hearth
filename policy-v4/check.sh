#!/bin/sh
# Rebuilds policy-v4/src as chain/policy-v4.wasm was built and says whether
# the bytes match. Built in a workspace of its own, with paths remapped: cargo
# names what is outside a workspace by its absolute path, which would change
# the bytes from one folder to another. `check.sh --write` writes the module.
set -eu
cd "$(dirname "$0")/.."
build=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$build"' EXIT
mkdir -p "$build/policy" "$build/policy-v4"
cp -R policy/rules "$build/policy/rules"
cp -R policy-v4/src policy-v4/Cargo.lock "$build/policy-v4/"
sed '/^\[profile/,$d' policy-v4/Cargo.toml > "$build/policy-v4/Cargo.toml"
{ printf '[workspace]\nmembers = ["policy-v4", "policy/rules"]\nresolver = "2"\n\n'; sed -n '/^\[profile/,$p' policy-v4/Cargo.toml; } > "$build/Cargo.toml"
mv "$build/policy-v4/Cargo.lock" "$build/Cargo.lock"
(cd "$build" && RUSTFLAGS="--remap-path-prefix=$HOME=/home --remap-path-prefix=$build=/hearth" \
  cargo build --release --target wasm32-unknown-unknown -p lease-policy)
out="$build/target/wasm32-unknown-unknown/release/lease_policy.wasm"
if [ "${1:-}" = --write ]; then cp "$out" chain/policy-v4.wasm; fi
cmp "$out" chain/policy-v4.wasm
echo "chain/policy-v4.wasm is this build of policy-v4/src"
