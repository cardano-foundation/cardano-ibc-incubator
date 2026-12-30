#!/usr/bin/env bash
set -euo pipefail
out=${1:?usage: run.sh NEW_DIRECTORY [--benchmark]}
trials=1
if [[ $# == 2 && "$2" == --benchmark ]]; then
  trials=6
elif [[ $# != 1 ]]; then
  echo 'usage: run.sh NEW_DIRECTORY [--benchmark]' >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
export GOWORK=off CGO_ENABLED=1
"$here/../build-wasm.sh"
"$here/build.sh" "$out"
cd "$out"
export INJECTIVE_SNAPSHOT="$repo/tests/injective-probabilistic-lifecycle/evidence/network-snapshot"
export HYBRID_WASM="$here/../contract/target"
export INJECTIVE_FIXTURES="$PWD/fixtures"
mkdir "$INJECTIVE_FIXTURES"
./injectived init hybrid --home "$PWD/node" --chain-id injective-777 >/dev/null 2>&1
jq -e '.app_state["08-wasm"].contracts == []' node/config/genesis.json >/dev/null
(cd "$here/../simapp" && go test -mod=readonly -count=1 -run '^TestExport(Injective|Replay)$' .)

export GOMAXPROCS=1
./probe -test.v -test.run '^(TestCompare|TestMainnet|TestRoundtrip)$' | tee comparison.log
# A fresh process must admit the next update without a warm-up block.
./probe -test.v -test.run '^TestMigration$' | tee migration.log
./probe -test.v -test.run '^TestResume$' | tee -a migration.log
./probe -test.v -test.run '^TestSnapshotRestore$' | tee -a migration.log
./probe -test.v -test.run '^TestArbitraryEra$' | tee -a migration.log
./probe -test.v -test.run '^Test(Replay|Competing|Traffic)$' | tee lifecycle.log
./probe -test.v -test.count "$trials" -test.run '^Test(Packed|Limits)$' | tee packed.log
if [[ "$trials" -gt 1 ]]; then
  python3 "$here/report.py"
fi
