#!/usr/bin/env bash
set -eu
out=${1:?provide a fresh build directory}
mkdir "$out"
out=$(cd "$out" && pwd)
repo=$(git rev-parse --show-toplevel)
here="$repo/tests/injective-probabilistic-lifecycle"
revision=6632cef271f7482f39f9c5d4b085adc1370e8b7e
git init -q "$out/source"
cd "$out/source"
git fetch -q --depth 1 "${INJECTIVE_REPOSITORY:-https://github.com/InjectiveFoundation/injective-core.git}" "$revision"
git checkout -q --detach "$revision"
sh "$repo/chains/cosmos/patch_cardano_probabilistic_light_client.sh" "$out/source" "$repo"

# The pinned CLI otherwise ignores --with-comet=false and starts consensus.
cp "$here/block-budget/host.go" cmd/injectived/block_budget.go
python3 - <<'PY'
from pathlib import Path
p = Path('cmd/injectived/start.go')
source = p.read_text()
old = 'svrCtx.Logger.Error("Running without CometBFT is not supported.")'
assert source.count(old) == 1
p.write_text(source.replace(old, 'return runBlockBudget(app)'))
PY
module=injective-chain/modules/cardano-probabilistic-light-client
cp -R "$here/probe" "$module/budgetprobe"
for file in "$module"/budgetprobe/*.go; do
  sed "s|github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core|github.com/InjectiveLabs/injective-core/$module/internal/core|g" "$file" > "$file.tmp"
  mv "$file.tmp" "$file"
done
export GOWORK=off GOTOOLCHAIN=go1.26.11 CGO_ENABLED=1 GOAMD64=v1 CGO_CFLAGS="-O2 -D__BLST_PORTABLE__"
go mod tidy
go build -mod=readonly -tags=mithril_blst -o "$out/injectived" ./cmd/injectived
go build -mod=readonly -tags=mithril_blst -o "$out/probe" "./$module/budgetprobe"
git -C "$repo" rev-parse HEAD > "$out/module-commit.txt"
go version -m "$out/injectived" > "$out/build-info.txt"
