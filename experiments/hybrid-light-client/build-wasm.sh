#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# wasmvm v2.2.3 rejects reference types. Compress the padded call_indirect
# relocations emitted by LLVM so the bytecode also passes MVP validation.
cd contract
export RUSTFLAGS="-Ctarget-cpu=mvp -Clink-arg=--compress-relocations"
for version in v1 v2; do
  features=""
  if [[ "$version" == v2 ]]; then features=v2; fi
  cargo +1.85.0 build --locked --release --target wasm32-unknown-unknown --features "$features"
  cp target/wasm32-unknown-unknown/release/hybrid_probe.wasm "target/$version.wasm"
done
