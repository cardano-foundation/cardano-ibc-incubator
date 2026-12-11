#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
qemu=${QEMU_X86_64:-qemu-x86_64}
command -v "$qemu" >/dev/null
cd "$root/cosmos/cardano-probabilistic-light-client-core"
export GOWORK=off CGO_ENABLED=1 GOOS=linux GOARCH=amd64 GOAMD64=v1
# CC may select a cross compiler when running this check on arm64 Linux.
export CGO_CFLAGS='-O2 -D__BLST_PORTABLE__'
go build -o "$work/cpu-probe" "$root/scripts/ci/blst-cpu-probe.go"
"$qemu" -cpu Nehalem "$work/cpu-probe" -adx=false -bmi2=false
"$qemu" -cpu Broadwell "$work/cpu-probe" -adx=true -bmi2=true
flags='-linkmode external -extldflags -static'
go test -c -tags netgo,osusergo,mithril_blst -ldflags "$flags" -o "$work/portable-crypto.test" ./mithril/crypto
go test -c -tags netgo,osusergo,mithril_blst -ldflags "$flags" -o "$work/portable-mithril.test" ./mithril
CGO_CFLAGS=-O2 go test -c -tags netgo,osusergo,mithril_blst -ldflags "$flags" -o "$work/nonportable.test" ./mithril/crypto
# Prove the default build is executable, then prove the old-CPU test detects
# its illegal-instruction startup failure rather than a loader problem.
# QEMU versions may report the target signal instead of BLST's own diagnostic.
"$qemu" -cpu Broadwell "$work/nonportable.test" -test.run '^$'
set +e
"$qemu" -cpu Nehalem "$work/nonportable.test" -test.run '^$' >"$work/nonportable.log" 2>&1
status=$?
set -e
cat "$work/nonportable.log"
if [[ "$status" != 132 ]] || ! grep -Eq 'Caught SIGILL in blst_cgo_init|uncaught target signal 4 \(Illegal instruction\)' "$work/nonportable.log"; then
 echo 'Non-portable control did not reproduce the expected BLST startup failure' >&2
 exit 1
fi
for model in Nehalem Broadwell; do
 echo "Verifying portable BLST on $model"
 (cd mithril/crypto && "$qemu" -cpu "$model" "$work/portable-crypto.test" -test.v -test.count=1 -test.timeout=5m -test.run '^Test')
 (cd mithril && "$qemu" -cpu "$model" "$work/portable-mithril.test" -test.v -test.count=1 -test.timeout=5m -test.run '^TestMainnet(StakeAnchor|BootstrapStake)$')
done
