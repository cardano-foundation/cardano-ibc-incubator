#!/usr/bin/env bash
# Work on a disposable checkout. Do not change the partner modules or Go module cache.
set -euo pipefail
out=${1:?provide a new build directory}
mkdir "$out"
out=$(cd "$out" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
export GOWORK=off CGO_ENABLED=1
revision=6632cef271f7482f39f9c5d4b085adc1370e8b7e
git init -q "$out/source"
cd "$out/source"
git fetch -q --depth 1 "${INJECTIVE_REPOSITORY:-https://github.com/InjectiveFoundation/injective-core.git}" "$revision"
git checkout -q --detach "$revision"
sh "$repo/chains/cosmos/patch_cardano_probabilistic_light_client.sh" "$out/source" "$repo"

# The fork ships 08-wasm messages but no keeper. Adapt the v8 keeper to
# Injective's CometBFT types and versioned store interface.
wasm=github.com/cosmos/ibc-go/modules/light-clients/08-wasm
version=v0.5.1-0.20241220160633-3f2a900052d7
go mod download -json "$wasm@$version" > "$out/wasm.json"
test "$(jq -r .Sum "$out/wasm.json")" = 'h1:J6XM/1WBNrzFPX0MZfoHWEALtiok4sRv1/hmQdu2Eok='
cp -R "$(jq -r .Dir "$out/wasm.json")" "$out/wasm"
chmod -R u+w "$out/wasm"
git -C "$out/wasm" apply "$here/wasm-v8.patch"
go mod edit -require="$wasm@$version" -replace="$wasm=../wasm" \
  -require=golang.org/x/crypto/openpgp@v0.1.0-deprecated

git apply "$here/app.patch"
cp "$here/admission.go" injective-chain/app/
module=injective-chain/modules/cardano-probabilistic-light-client
mkdir "$module/wasmhost"
# Both clients must share one copy of the core. Registering its SDK errors twice panics.
sed "s|github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core|github.com/InjectiveLabs/injective-core/$module/internal/core|g" \
  "$here/../simapp/wasmhost/query.go" > "$module/wasmhost/query.go"
cp -R "$here/probe" "$module/probe"
go build -mod=mod -ldflags='-s -w' -o "$out/injectived" ./cmd/injectived
go version -m "$out/injectived" > "$out/build-info.txt"
go test -c -mod=readonly -ldflags='-s -w' -o "$out/probe" "./$module/probe"
