#!/usr/bin/env bash
# Local fixtures explicitly sponsor their test asset before the Cosmos send.
# Never load an operator key or sign a registration through Hermes.
set -euo pipefail
cd "$(dirname "$0")/.."
channel="${1:?expected Cardano channel}"
denom="${2:?expected denomination}"
[[ "$channel" =~ ^channel-(0|[1-9][0-9]*)$ ]] || exit 1
case "$denom" in
  stake|utest|inj) ;;
  *) echo "Unsupported devnet voucher denomination: $denom" >&2; exit 1 ;;
esac
endpoints=../../.caribic/devkit/endpoints.env
unset DEPLOYER_SK OGMIOS_HTTP_URL OGMIOS_WS_URL OGMIOS_API_KEY KUPO_API_KEY
export CARDANO_NETWORK_MAGIC=42
for key in KUPO_URL OGMIOS_URL; do
  url=$(sed -n "s/^$key=//p" "$endpoints" | tr -d "'\"")
  [[ "$url" =~ ^http://(127\.0\.0\.1|localhost):[0-9]+/?$ ]] || { echo "Expected local DevKit $key" >&2; exit 1; }
  export "$key=$url"
done

payer=$(deno run --no-prompt --env-file=.env.default --allow-net --allow-env --allow-read scripts/get-wallet-address.ts | jq -er '.address')
trace="transfer/$channel/$denom"
response=$(curl --fail-with-body -sS -H 'Content-Type: application/json' \
  --data "$(jq -nc --arg trace "$trace" --arg signer "$payer" '{full_denom:$trace,signer:$signer}')" \
  http://127.0.0.1:8000/api/cardano/vouchers/register)
if jq -e '.registered == true' <<<"$response" >/dev/null; then
  exit 0
fi
unsigned=$(mktemp)
trap 'rm -f "$unsigned"' EXIT
jq -er '.unsigned_tx.value' <<<"$response" >"$unsigned"
echo "Registering $trace with the local deployment fixture"
# The signer confirms the submitted transaction through Kupo using /usr/bin/curl.
deno task devnet:fixture scripts/sign-submit-unsigned-tx.ts "$unsigned"
