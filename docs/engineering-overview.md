# The Engineering Behind Cardano IBC

Suppose you send 10 ATOM to Cardano. The Cosmos chain locks the ATOM in escrow and Cardano issues vouchers for them. The relayer goes offline before it can carry the acknowledgement back to Cosmos.

If the Cosmos chain refunded you when the deadline passed, you would have both the ATOM and the vouchers. **A timeout refund requires proof that Cardano had no receipt for the packet at or after the deadline.** That rule must hold across restarts and upgrades.

## Implementing IBC within eUTxO

Cardano stores state in unspent transaction outputs (UTxOs). To change a record, a transaction spends the output that holds it and creates its successor. Two transactions cannot spend the same output. Putting every IBC record in one output would make unrelated transfers compete for it.

Each client, connection and channel has its own output. A unique token identifies it across updates. When a channel opens, [Aiken validators](../cardano/onchain/lib/ibc/implementation/host_state_stt.ak) require the same transaction to update the channel and a shared Merkle root in an output called `HostState`. A counterparty can then verify the channel state against that root.

### Packet lanes

Each token transfer channel (ICS-20) splits packet state across outputs called [packet lanes](../cardano/onchain/lib/ibc/core/ics-004/packet_lane_datum.ak). Each lane has its own root. Receives on different lanes can proceed independently. Sends still share a sequence counter so two packets cannot take the same number.

On Cardano a sender funds a transfer request and can cancel it until a batch turns it into a packet. A lane holds up to 64 outstanding sends. Acknowledgement or timeout processing frees a slot. Receipts and acknowledgement hashes stay in the tree without filling the live output. The [Gateway rebuilds proofs](../cardano/gateway/README.md#historical-ibc-proofs) from transaction history even after losing its local cache.

### Voucher registration

For the ATOM transfer, a sponsor first registers `transfer/channel-7/uatom` on Cardano. The sponsor funds a CIP-68 reference NFT that records the full route and denomination. A [registration proof](../cardano/onchain/validators/trace_registry.ak) establishes that the voucher has no previous registration. That creates no spendable tokens. The receive transaction verifies the packet, mints the vouchers and records the receipt and acknowledgement hash in the lane. A second delivery fails because the receipt already exists.

Anyone can sponsor registration. The sponsor cannot reclaim the locked ADA. If a packet arrives first, Hermes defers it until registration or timeout. A mint above [Cardano’s signed 64-bit limit](../RISKS_AND_LIMITATIONS.md#ics-20-voucher-mint-limits) produces an error acknowledgement so the sender can recover the funds.

## Verifying two different settlement models

**Cardano verifies that Cosmos sent the packet.** The [Tendermint light client](../cardano/onchain/lib/ibc/client/ics-007-tendermint-client/cometbft/verifier.ak) starts from a trusted checkpoint. It checks header times, validator sets and signatures representing more than two thirds of the new validator set’s voting power. When skipping heights it also checks the signers’ voting power in the trusted set. This relies on enough of that set remaining honest during the trusting period. Cardano checks the packet commitment against the application root (`app_hash`) in the signed header.

An authenticated cache lets Cardano reuse validator set hashes and voting power totals. The Gateway evaluates the direct update with a 5% reserve for signed size, memory and CPU. When needed it splits verification across transactions. The new height becomes usable only after the last check succeeds.

**Cosmos verifies the Cardano acknowledgement.** Cardano headers have no root for the full ledger state. A block body shows when a transaction created a lane output. It cannot show whether a later transaction spent it. The [Go light client](../cosmos/cardano-probabilistic-light-client-core/README.md) starts from a trusted checkpoint and [follows the tokens](../cosmos/cardano-probabilistic-light-client-core/packet_state_snapshot.go) identifying `HostState` and the lanes. It checks consecutive headers and transaction bodies through the proposed proof height.

The operator also trusts an initial Mithril verification key. Mithril certifies each epoch’s stake distribution. The client uses that stake to check block producers’ eligibility and verifies their signatures. It requires at least 24 descendant blocks. At least five [qualifying pools](../RISKS_AND_LIMITATIONS.md#how-the-cardano-light-client-decides-settlement) must produce blocks in that window and together account for at least 5.11% of active stake after credit limits.

A [missing stake certificate](../RISKS_AND_LIMITATIONS.md#dependence-on-mithril-stake-certificates) can stall verification. The client relies on observers for canonical history. If Cardano rolls back an accepted block, IBC cannot undo a transfer that Cosmos already executed.

## Keeping independent implementations consistent

Take packet `17` on `channel-7` with 16 lanes. The [Aiken validator](../cardano/onchain/lib/ibc/core/ics-004/packet_lanes.ak) selects lane `1` because `17 % 16 = 1`. The receipt key is `receipts/ports/transfer/channels/channel-7/sequences/17`. The [Gateway](../packages/cardano-ibc-tx-builder-runtime/src/packetLaneHistory.ts) replays transaction history to reconstruct the same root. The [Go verifier](../cosmos/cardano-probabilistic-light-client-core/packet_lanes.go) checks the path, lane and proof height. It [rejects a timeout proof from another lane](../cosmos/cardano-probabilistic-light-client-core/packet_lanes_test.go) even if that lane is empty.

Once the relayer comes back online it can prove that the lane contains the acknowledgement hash. Cosmos clears the pending send and keeps the 10 ATOM in escrow to back the vouchers.

### Commitment encodings

For a channel proof, [Aiken](../cardano/onchain/lib/ibc/implementation/commitment_codec.ak) commits the channel fields in CBOR. The Gateway builds an ICS-23 Merkle proof over those bytes. [Go](../cosmos/cardano-probabilistic-light-client-core/ibc_state_proof.go) verifies the original bytes against the root before [comparing the decoded fields](../cosmos/cardano-probabilistic-light-client-core/commitmentcodec/) with the protobuf value that `ibc-go` expects. Re-encoding an equivalent value can change the root.

Packet lanes commit the raw packet commitment and acknowledgement hash. A receipt is the byte `0x01`. The older `HostState` packet path wraps values in CBOR and records an empty byte string as `0x40`. Both distinguish a receipt from an absent leaf. The Go adapters support receipt absence proofs for unordered timeouts and reject receipt membership proofs.

[Shared vectors](../tests/ibc-state-commitment/) pin the encodings, roots and proofs. Older client records have eight fields and omit `upgrade_path`. Older channel records have five fields and omit `upgrade_sequence`. The readers accept those omissions only for the default values. The [schema check](../scripts/ci/check-aiken-wire-schema.mjs) compares the Aiken blueprint with the [reviewed layouts](../cardano/onchain/wire-schema.lock.json). Deploy compatible readers before changing what writers commit. Keep historical readers while any outstanding claim needs them.

## Preserving assets and obligations through upgrades

### Cardano contracts

A Cardano script address depends on the script’s hash. Replacing the script can leave funds at the old address. The bridge keeps [permanent spending guards](adr/1177-aiken-forwarding-upgrades.md) at the same addresses. Each guard requires the transaction to run the logic selected by a governance registry. Governance can change that logic while escrow, tokens and existing records stay in place. This mechanism cannot replace the guards or packet lane scripts.

A standard upgrade stops new outbound transfers after a governance delay of at least 24 hours. Acknowledgements and refunds can continue. Activation waits for every lane to clear its outgoing commitments. If broken code prevents settlement, governance can approve a repair with packets outstanding. The same delay applies. The replacement must honor those claims. A fresh deployment does not inherit them automatically.

<details>
<summary>How operators change the active contracts or retire a deployment</summary>

Use the [migration tool](../cardano/offchain/scripts/migrate-deployment.ts) with the full operator manifest. Inspect the current registry and prepare a plan against the reviewed blueprint. Publish the candidate scripts before requesting authorization. Keep the updated manifest, plan and submission outbox even if the release is cancelled. Governance approves the mode, implementation hashes and compatibility commitment.

After the delay, `activate` checks up to 16 lanes per transaction. If a packet remains, settle it and resume with the same plan and outbox. An expired proposal still needs cancellation to lift the send restriction. After activation run `verify`, export the public manifest and [refresh Hermes](../caribic/README.md#hermes-signing). Rebuild transactions that reference an older registry output.

Governance can replace a lost deployer key after the delay. Ordinary transfers do not require it. `MintLock` blocks new voucher issuance while still permitting returns and settlement subject to emergency restrictions. [Shutdown](../cardano/offchain/scripts/shutdown-deployment.ts) requires the deployer and a governance quorum. It is irreversible. Cleanup must wait for both the grace period and outstanding obligations to clear. Shutdown never refunds a packet automatically.

</details>

### Clients and connections

A [compatible Cosmos upgrade](../cosmos/cardano-probabilistic-light-client-core/README.md#upgrade-an-existing-client) preserves the client ID and historical proof state. If the client expires or freezes, [governance recovery](../cosmos/cardano-probabilistic-light-client-core/README.md#recover-a-client) can install a newer compatible checkpoint under the same ID. Recovery invalidates the old proof roots. The lane retains the acknowledgement hash so Hermes can relay a fresh proof if the Gateway still has the transaction history.

In the other direction, the [Tendermint client on Cardano](../RISKS_AND_LIMITATIONS.md#client-upgrade) needs proof that the original Cosmos chain authorized its successor. Recovering a frozen or expired Tendermint client requires a compatible active substitute and delayed approval by the Cardano registry quorum.

On `ibc-go` v8 a transfer channel can switch connections within the same deployment. The old connection authenticates the handover. Both sides stop new sends and settle outstanding packets. Cardano checks every lane and waits for the counterparty to open first. The new receive sequence boundary rejects replays from the old route. Keeping `channel-7` preserves the voucher’s denomination. This path cannot change the ordering or version and is unavailable on v10.

### Ledger changes

A change in minimum ADA can make an existing output too small to recreate. Builders must price the replacement under the [active ledger parameters](../packages/cardano-ibc-tx-builder-runtime/src/protocolParameters.ts) and allow the wallet to fund the difference. Recheck fees, validity intervals, script costs and execution limits whenever the rules change.

A producer’s advertised version alone cannot identify which block encoding applies. For a [Cardano hard fork](../tests/cardano-hard-fork/README.md), check that one update across the boundary agrees with two separate updates. Preserve trust deadlines, proof roots, sequences and backing. A packet sent before a compatible upgrade must still settle exactly once on its original channel.

## Demonstrating the implementation

The [Aiken tests](../cardano/onchain/lib/ibc/core/ics-004/packet_lane_datum.test.ak) check that a receive cannot be replayed or applied to another lane. The [funds tests](../cardano/offchain/src/funds-lifecycle.fuzz.test.ts) run sequences of transfers through compiled validators on one unordered channel. One [packet lane test](../cardano/offchain/src/packet-lane-transactions.test.ts) receives 40 packets on a lane, clears the local cache and reconstructs the first acknowledgement proof. It also rejects a repeat delivery. These fixtures supply the counterparty consensus state.

The [local recovery rehearsal](../caribic/README.md#focused-probabilistic-client-recovery-test) exercises a route through expiry, governance recovery, a new transfer and a timeout refund. The [external host tests](../tests/light-client-partner/README.md) check that a pending packet survives a storage migration and restart.

In a [replay of 12,919 Cardano mainnet blocks](../scripts/benchmarks/cardano-block-openings/README.md), the Gateway and Go produced identical evidence for every block. The sample covers one day in each of three epochs.

The [Tendermint benchmark](../tests/tendermint-cache/evidence/report.json) used a signed Injective header with 45 validators. All 32 updates fit in one Cardano transaction each under the [protocol 11 test limits](../caribic/README.md#local-network-limits). The highest update fee in that run was 2.622375 ADA excluding setup. A separate [Gateway test](../cardano/gateway/src/scripts/ci/tendermint-cache.cjs) required staged verification for a generated 100-validator set with 67 signatures.

In a [Cardano emulator rehearsal](adr/1177-aiken-forwarding-upgrades.md#cost-and-evidence), eight transactions checked 128 empty lanes and one more activated the release. All 650 seeded bridge outputs stayed in place. A [local Injective binary upgrade](../tests/injective-probabilistic-lifecycle/evidence/devnet-upgrade/populated.json) preserved a pending packet on `channel-0`.

The bridge remains pre-production. The [full migration rehearsal](../.github/workflows/migration-rehearsal.yml) still needs to demonstrate both directions of the channel upgrade on local v8 and the intended Injective application. It must cover outstanding packets, circulating vouchers, cancellation, timeout and relayer restarts during the switch.
