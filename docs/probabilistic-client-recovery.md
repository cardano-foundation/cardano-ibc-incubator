# Probabilistic client recovery

Use this procedure to recover an expired or frozen Cardano client on Cosmos while preserving the original route. The **subject** is the client already on the connection. The **substitute** supplies a trusted checkpoint. Check the [recovery rules](probabilistic-light-client.md#substitute-client-recovery) before selecting it.

## Injective operator runbook

### Prepare and preflight

1. Confirm the deployed binary with the Injective operators. Record `injectived version`, the source commit, binary hash and `go version -m` output. Check `allowed_clients` for `08-cardano-probabilistic`. Stop if you cannot verify that the binary implements recovery and its storage requirements. A governance proposal cannot install missing code.
2. Record the subject's ID, type, status, latest proof height and checkpoint. For every affected connection record the channel IDs and states, sequence counters, outstanding commitments, escrow balances and voucher traces. Retain this snapshot for comparison after recovery.
3. Create the substitute on the same Cardano deployment. Check [every compatibility field](probabilistic-light-client.md#recovery-compatibility) and the trusting period the subject will inherit. Leave enough time for voting and any counter checks. Confirm that bootstrap is complete and both the checkpoint and proof height have advanced.
4. Keep the substitute updated with a dedicated relayer throughout voting. If waiting for natural expiry, stop updates to the subject. Confirm the subject is expired or genuinely frozen before execution. Never fabricate misbehaviour to force recovery. Allow for downtime while the route depends on an inactive client.

### Submit through governance

Check `injectived tx ibc client recover-client --help` on the deployed release. Confirm the authority, voting period and deposit with the operators. Supply the network's fee and node flags when running this template.

```sh
injectived tx ibc client recover-client \
  "$SUBJECT_CLIENT_ID" "$SUBSTITUTE_CLIENT_ID" \
  --title "Recover Cardano probabilistic client" \
  --summary "Recover the existing client from the verified substitute" \
  --deposit "$DEPOSIT" --from "$PROPOSER" --chain-id "$INJECTIVE_CHAIN_ID"
```

Publish the comparison and route snapshot for voters. The proposal asks the IBC authority to execute `MsgRecoverClient`. Record the substitute's checkpoint at execution. Later updates to the substitute do not move that recovery target.

### Finish a pending recovery

Check the execution result and events. A passed proposal can leave the subject frozen while the client checks certificate counters. If you see `probabilistic_recovery_pending`, a funded signer can submit `/ibc.lightclients.probabilistic.v1.MsgContinueClient` on the host chain with these fields.

| Field | Value |
|---|---|
| `signer` | Funded signer's host-chain address |
| `client_id` | Original subject ID |
| `operation` | `12` |

Wait for each transaction to commit and check its result before continuing. Stop when you see `probabilistic_recovery_activated`. Skip continuation if governance execution already activated the client. If the pinned checkpoint expires, the substitute becomes invalid or a counter regresses, keep relay paused. A [fresh governance authorization](probabilistic-light-client.md#approval-and-activation) must select a valid replacement.

### Verify and resume

1. Query the original subject ID. Require `Active` and the pinned recovery height and checkpoint. Verify that the original connections and channels are open and still use the subject. Compare sequences, commitments, escrow and voucher traces with the snapshot.
2. Submit an ordinary update to the subject. Respect the connection delays. Relay a small Cardano-to-Injective transfer to check membership and allow a controlled Injective-to-Cardano transfer to time out to check non-membership and refund.
3. Verify the original denominations and reconcile balances and escrow with the transfers, refund and fees before resuming automatic relay.

If execution or a check fails, keep relay stopped. Preserve both clients and the route, keep the substitute active and compare events with the snapshot. A rejected transaction leaves earlier committed steps in place. Do not delete the subject or rebuild the channel.

## Local end-to-end test

Use a disposable local Cardano stack and a fresh Classic Cosmos profile. The test creates a route, sends funds, temporarily changes the Gateway trusting period and takes over Hermes packet delivery. Never run it on a shared or public network or reuse a profile with `--chain-flag stateful=true`.

Install the current Caribic and Hermes binaries. From the repository root run the following for `v8-classic`. Repeat on a clean stack with `v10-classic` in both commands. The test does not support `v10-v2`.

```sh
caribic start --clean
caribic chain start --chain cosmos --network v8-classic
caribic health-check
caribic test --light-client recover-client --chain cosmos --network v8-classic
```

The [scenario](../chains/cosmos/scripts/run_light_client_recovery.sh) waits for natural expiry, recovers through governance and checks that the same route retains its pending packet, vouchers and escrow. It then checks a new transfer and a timeout refund. Inspect the Cardano escrow snapshots in the output. The [escrow reader](../cardano/offchain/scripts/recovery-escrow.ts) uses `KUPO_URL` and `OGMIOS_URL` on local ports `1442` and `1337` by default. Set `BRIDGE_MANIFEST` if the manifest is outside `cardano/offchain/deployments/bridge-manifest.json`.

Let cleanup finish. After a forced interruption, restore the previous `CARDANO_CLIENT_TRUSTING_PERIOD_SECONDS` in `cardano/gateway/.env`, then run the following from the repository root.

```sh
docker compose -f cardano/gateway/docker-compose.yml up -d --force-recreate app
caribic start relayer --network local
```

For the staged recovery retry test run `go test . -run '^TestAppFailedStagedRecoveryAllowsAuthorizedRetry$'` in each [v8](../cosmos/cardano-probabilistic-light-client-v8) and [v10](../cosmos/cardano-probabilistic-light-client-v10) adapter directory. To test the escrow reader separately, first generate `plutus.json` with `aiken build --deny --trace-level silent` in `cardano/onchain`. Then run `deno task test:recovery-escrow` in `cardano/offchain`.
