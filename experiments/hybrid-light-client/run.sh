#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ $# -eq 1 && "$1" == --benchmark ]]; then
  export HYBRID_REPORT="$PWD/results/baseline.json"
elif [[ $# -ne 0 ]]; then
  echo "usage: $0 [--benchmark]" >&2
  exit 2
fi

# wasmvm v2.2.3 rejects reference types. Compress the padded call_indirect
# relocations emitted by LLVM so the bytecode also passes MVP validation.
cd contract
cargo +1.85.0 test --lib --locked
export RUSTFLAGS="-Ctarget-cpu=mvp -Clink-arg=--compress-relocations"
for version in v1 v2; do
  features=""
  if [[ "$version" == v2 ]]; then features=v2; fi
  cargo +1.85.0 build --locked --release --target wasm32-unknown-unknown --features "$features"
  cp target/wasm32-unknown-unknown/release/hybrid_probe.wasm "target/$version.wasm"
done

cd ../simapp
GOWORK=off go test -mod=readonly -count=1 -cpu=1 -v .
