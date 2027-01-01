#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ $# -eq 1 && "$1" == --benchmark ]]; then
  export HYBRID_REPORT="$PWD/results/baseline.json"
elif [[ $# -ne 0 ]]; then
  echo "usage: $0 [--benchmark]" >&2
  exit 2
fi

(cd contract && cargo +1.85.0 test --lib --locked)
./build-wasm.sh
cd simapp
GOWORK=off go test -mod=readonly -count=1 -cpu=1 -v .
