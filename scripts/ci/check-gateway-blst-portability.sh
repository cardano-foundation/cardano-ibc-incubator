#!/usr/bin/env bash
set -euo pipefail
image=${1:?Usage: check-gateway-blst-portability.sh IMAGE}
qemu=${QEMU_X86_64:-qemu-x86_64}
command -v "$qemu" >/dev/null
# The current release job produces amd64 images. Do not silently skip the check
# if a future build changes its architecture.
[[ $(docker image inspect --format '{{.Architecture}}' "$image") == amd64 ]]
work=$(mktemp -d)
container=""
cleanup() {
 if [[ -n "$container" ]]; then docker rm "$container" >/dev/null; fi
 rm -rf "$work"
}
trap cleanup EXIT
container=$(docker create "$image")
docker cp "$container:/usr/local/bin/cardano-client-prepare" "$work/prepare"
# Reaching this specific application error proves that the exact image binary
# passed its native constructors on the old CPU. It performs no network calls.
set +e
printf '{}\n' | timeout 30 "$qemu" -cpu Nehalem "$work/prepare" >"$work/result" 2>&1
status=$?
set -e
cat "$work/result"
if [[ "$status" != 1 ]] || ! grep -qx 'client preparation requires a Mithril aggregator' "$work/result"; then
 echo 'Gateway preparation binary did not start successfully without ADX' >&2
 exit 1
fi
