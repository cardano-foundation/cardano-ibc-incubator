# The Engineering Behind Cardano IBC

Suppose you send 10 ATOM to Cardano. The Cosmos chain locks the ATOM in escrow and Cardano issues vouchers for them. The relayer goes offline before it can carry the acknowledgement back to Cosmos.

If the Cosmos chain refunded you when the deadline passed, you would have both the ATOM and the vouchers. **A timeout refund requires proof that Cardano had no receipt for the packet at or after the deadline.** That rule must hold across restarts and upgrades.

## Implementing IBC within eUTxO

Cardano stores state in unspent transaction outputs (UTxOs). To change a record, a transaction spends the output that holds it and creates its successor. Two transactions cannot spend the same output. Putting every IBC record in one output would make unrelated transfers compete for it.

Each client, connection and channel has its own output. A unique token identifies it across updates. When a channel opens, Aiken validators require the same transaction to update the channel and a shared Merkle root in an output called `HostState`. A counterparty can then verify the channel state against that root.

Each token transfer channel (ICS-20) splits packet state across outputs called [packet lanes](INVARIANTS.md#packet-lanes-and-funded-transfers). Each lane has its own root. Receives on different lanes can proceed independently. Sends still share a sequence counter so two packets cannot take the same number.

A sponsor first [registers the voucher](cardano-trace-registry.md) by recording the route and denomination, for example `transfer/channel-7/uatom`. That creates no spendable tokens. The receive transaction verifies the packet, mints the vouchers and records the receipt and acknowledgement hash in the lane. A second delivery fails because the receipt already exists.

## Verifying two different settlement models

**Cardano verifies that Cosmos sent the packet.** The [Tendermint light client](../cardano/onchain/lib/ibc/client/ics-007-tendermint-client/cometbft/verifier.ak) starts from a trusted checkpoint. It checks header times, validator sets and signatures representing more than two thirds of the new validator set’s voting power. When skipping heights it also checks the signers’ voting power in the trusted set. This relies on enough of that set remaining honest during the trusting period. Cardano then checks the packet commitment against the application root (`app_hash`) in the signed header.

An [authenticated cache](tendermint-validator-cache.md) lets Cardano reuse validator set hashes and voting power totals. If a direct update cannot fit within the [transaction budget](cardano-protocol-assumptions.md#transaction-construction), the Gateway splits verification across transactions. The new height becomes usable only after the last check succeeds.

**Cosmos verifies the Cardano acknowledgement.** Cardano headers have no root for the full ledger state. A block body shows when a transaction created a lane output. It cannot show whether a later transaction spent it. The [Go light client](probabilistic-light-client.md) starts from a trusted checkpoint and follows the tokens identifying `HostState` and the lanes. It checks consecutive headers and transaction bodies through the proposed proof height.

The operator also trusts an initial Mithril verification key. Mithril certifies each epoch’s stake distribution. The client uses that stake to check block producers’ eligibility and verifies their signatures. It then waits for at least 24 descendant blocks. At least five [qualifying pools](../RISKS_AND_LIMITATIONS.md#how-the-cardano-light-client-decides-settlement) must produce blocks in that window and together account for at least 5.11% of active stake after credit limits.

A missing stake certificate can stall verification. The client also relies on observers for canonical history. If Cardano rolls back an accepted block, IBC cannot undo a transfer that Cosmos already executed.

## Keeping independent implementations consistent

Take packet `17` on `channel-7` with 16 lanes. The [Aiken validator](../cardano/onchain/lib/ibc/core/ics-004/packet_lane_datum.ak) records the receipt at `receipts/ports/transfer/channels/channel-7/sequences/17` in lane `1` because `17 % 16 = 1`. The [Gateway](../packages/cardano-ibc-tx-builder-runtime/src/packetLaneHistory.ts) replays transaction history to reconstruct the same root. The [Go verifier](../cosmos/cardano-probabilistic-light-client-core/packet_lanes.go) checks the path, lane and proof height. It [rejects a timeout proof from another lane](../cosmos/cardano-probabilistic-light-client-core/packet_lanes_test.go) even if that lane is empty.

Once the relayer comes back online it can prove that the lane contains the acknowledgement hash. Cosmos clears the pending send and keeps the 10 ATOM in escrow to back the vouchers.

For a channel proof, Aiken commits the channel fields in CBOR. The Gateway builds an ICS-23 Merkle proof over those bytes. Go verifies the original bytes against the root before comparing the decoded fields with the protobuf value that `ibc-go` expects. [Shared test vectors](../tests/ibc-state-commitment/) pin the encodings, roots and proofs. A [schema check](cardano-commitment-codec.md#protected-source-records) catches changes to the order of fields that Go reads.

## Preserving assets and obligations through upgrades

A Cardano script address depends on the script’s hash. Replacing the script can leave funds at the old address. The bridge keeps [permanent spending guards](adr/1177-aiken-forwarding-upgrades.md) at the same addresses. Each guard requires the transaction to run the logic selected by a governance registry. Governance can change that logic while escrow, tokens and existing records stay in place. This mechanism cannot replace the guards or packet lane scripts.

A [standard upgrade](state-preserving-redeployment.md#upgrading-validator-logic) stops new outbound transfers after a governance delay of at least 24 hours. Acknowledgements and refunds can continue. Activation waits for every lane to clear its outgoing commitments. If broken code prevents settlement, governance can approve a repair with packets outstanding. The same delay applies. The replacement must honor those claims. A fresh deployment does not inherit them automatically.

A [compatible Cosmos upgrade](probabilistic-light-client.md#host-chain-software-upgrades) preserves the client ID and historical proof state. If the client expires or freezes, [governance recovery](probabilistic-client-recovery.md) can install a newer compatible checkpoint under the same ID. Recovery invalidates the old proof roots. The lane retains the acknowledgement hash so [Hermes](hermes.md) can relay a fresh proof if the Gateway still has [the transaction history](FAQ.md#does-ics-20-packet-history-need-pruning).

If the connection must change, [channel upgrades](channel-upgrades.md) on `ibc-go` v8 let both sides settle packets before switching. The old connection authenticates the handover. Keeping `channel-7` preserves the voucher’s denomination. This path is unavailable on v10.

## Demonstrating the implementation

One [compiled transaction test](../cardano/offchain/src/packet-lane-transactions.test.ts) receives 40 packets on one lane, clears the local history cache and reconstructs the first acknowledgement proof. It also rejects a repeat delivery. The [test harness](INVARIANTS.md#current-coverage-boundary) supplies the counterparty consensus state.

The [local recovery rehearsal](probabilistic-client-recovery.md#local-end-to-end-test) exercises a route through expiry, governance recovery, a new transfer and a timeout refund.

The [Tendermint benchmark](../tests/tendermint-cache/evidence/report.json) used a signed Injective header with 45 validators. All 32 updates fit in one Cardano transaction each under the [protocol 11 test limits](caribic-network-limits.md). The highest update fee in that run was 2.622375 ADA excluding setup. A separate [Gateway test](../cardano/gateway/src/scripts/ci/tendermint-cache.cjs) required staged verification for a generated 100-validator set with 67 signatures.

In a [Cardano emulator rehearsal](adr/1177-aiken-forwarding-upgrades.md#cost-and-evidence), eight transactions checked 128 empty lanes and one more activated the release. All 650 seeded bridge outputs stayed in place. A [local Injective binary upgrade](../tests/injective-probabilistic-lifecycle/evidence/devnet-upgrade/populated.json) preserved a pending packet on `channel-0`.

The bridge remains pre-production. The [release rehearsal](channel-upgrades.md#before-release) still needs to demonstrate the complete connection change with packets in flight and vouchers in circulation on the intended Injective application.
