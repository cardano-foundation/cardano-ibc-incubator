#!/usr/bin/env bash
# Run after injective/run.sh. Use the pinned submodule in a disposable
# directory so the test does not modify the relayer checkout.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
out=$(cd "${1:?usage: check-hermes.sh INJECTIVE_RUN_DIRECTORY}" && pwd)
pin=$(git -C "$repo" rev-parse HEAD:relayer)
source=${HERMES_REPOSITORY:-"$repo/relayer"}
git -C "$source" cat-file -e "$pin^{commit}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -C "$source" archive "$pin" | tar -xf - -C "$work"
cd "$work"
mkdir -p crates/relayer/examples
cp "$here/hermes.rs" crates/relayer/examples/hybrid_check.rs
export CARGO_TARGET_DIR="$work/target"
cargo +1.98.1 build --locked --manifest-path crates/relayer/Cargo.toml --example hybrid_check
export HYBRID_HERMES="$CARGO_TARGET_DIR/debug/examples/hybrid_check"
export INJECTIVE_SNAPSHOT="$repo/tests/injective-probabilistic-lifecycle/evidence/network-snapshot"
export HYBRID_WASM="$here/../contract/target"
cd "$out"
GOMAXPROCS=1 ./probe -test.v -test.run '^Test(HermesDiscovery|Replay|Traffic)$' | tee hermes.log
