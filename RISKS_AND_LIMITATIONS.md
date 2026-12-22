# Architectural Challenges

Author: Julius Tranquilli, https://github.com/jtranq

This document covers fundamental limitations of Cardano consensus and the risks of relaying IBC packets between Cardano and Cosmos chains.

**Reviewed against [`main` at `ebd46039`](https://github.com/cardano-foundation/cardano-ibc-incubator/commit/ebd460396605d1cfa1664989cf43f6019dee62d7) on December 22, 2026.** The maintained light client is `08-cardano-probabilistic`. We removed the older Mithril light client but still rely on [Mithril for stake distributions](#dependence-on-mithril-stake-certificates).

## Fundamental Limitations of Cardano

In this table Cosmos refers to a typical Cosmos SDK chain running CometBFT.

| Capability | Ethereum | Cosmos | Cardano |
|---|---|---|---|
| Authenticated access to consensus participants | [Beacon state commitments](https://github.com/ethereum/consensus-specs/blob/master/specs/altair/beacon-chain.md#beaconstate) | [Validator set commitments](https://github.com/cometbft/cometbft/blob/v0.38.x/spec/core/data_structures.md#header) | No analogy |
| Explicit consensus finality | [Casper FFG](https://ethereum.org/en/developers/docs/consensus-mechanisms/pos/#finality) | [BFT commits](https://github.com/cometbft/cometbft/blob/v0.38.x/spec/core/data_structures.md#commit) | No analogy |
| Authenticated ledger state root | [`stateRoot`](https://ethereum.org/en/developers/docs/blocks/) | [`app_hash`](https://github.com/cometbft/cometbft/blob/v0.38.x/spec/core/data_structures.md#header) | No analogy |
| Native state membership and non-membership proofs | [Merkle Patricia proofs](https://eips.ethereum.org/EIPS/eip-1186) | [ICS-23 proofs](https://github.com/cosmos/ibc/tree/main/spec/core/ics-023-vector-commitments) | No analogy |
| Efficient light client synchronization | [Sync committees](https://ethereum.org/en/developers/docs/nodes-and-clients/light-clients/) | [Skipping verification](https://github.com/cometbft/cometbft/blob/v0.38.x/light/verifier.go#L17-L31) | No analogy |
| Economic penalties for equivocation | [Slashing](https://ethereum.org/en/developers/docs/consensus-mechanisms/pos/rewards-and-penalties/) | [Slashing](https://github.com/cosmos/cosmos-sdk/tree/v0.53.4/x/slashing) | No analogy |

Until a CIP is merged and implemented for each “No analogy” entry, Cardano IBC will remain an exercise in solving consensus and ledger problems at the application level.

### No Authenticated Access to Epoch Stake Distribution

**Cardano consensus as it exists today makes it impossible for an IBC light client to independently verify the stake distribution used for leader election from Cardano block headers alone.** This is a fundamental limitation of Cardano itself. Any implementation of Cardano IBC would encounter exactly the same problem.

Our light client needs this information both to verify slot leader eligibility and to calculate probabilistic settlement. Without reconstructing Cardano's ledger state we currently depend on Mithril to certify each epoch's stake distribution. This introduces additional trust assumptions and a critical dependency on Mithril's availability.

Until Cardano provides [authenticated access to consensus state](https://github.com/cardano-foundation/CIPs/pull/1377), interoperability protocols are forced to work around this limitation. We consider addressing this at the consensus level a fundamental requirement for Cardano to properly support trust-minimized interoperability with other blockchains.

### Cardano Settlement Time

Every IBC state change on Cardano is subject to the same probabilistic settlement guarantees as any other Cardano transaction. On mainnet, reaching the protocol's immutability threshold of `2,160` descendant blocks takes [approximately 12 hours](https://developers.cardano.org/docs/developers/curriculum/fundamentals/consensus-and-ouroboros/#block-diffusion-and-the-security-parameter-k) under normal network conditions. Waiting this long before allowing another blockchain to act on Cardano state would make most practical IBC applications unusable.

Consequently, our light client accepts Cardano state well before it reaches immutability. **This means Cardano IBC operates with weaker settlement guarantees than Cardano consensus itself provides.** If Cardano subsequently rolls back an accepted state change, IBC has no mechanism to reverse the corresponding state changes already executed on another blockchain.

### No Ledger State Root in Cardano Block Headers

Cardano block headers commit to the contents of each block but contain no Merkle root representing the resulting ledger state. Consequently, proving that a UTxO was created does not establish that it remains unspent at a subsequent height. This limitation fundamentally shapes the architecture of Cardano IBC, necessitating our own authenticated state commitments, on-chain validators that enforce their evolution and a light client that inspects intervening transaction bodies to track relevant state transitions. It is a significant contributor to the protocol’s implementation complexity, verification costs, relayer bandwidth requirements and audit surface.

## Consensus Background

Ouroboros and Tendermint differ in how blocks are produced and in the evidence a light client can verify. When bridging Cardano and Cosmos, we need to understand both who produced a block and what evidence makes its state acceptable to the other chain.

Tendermint produces a header at each height and a commit containing signatures from more than two-thirds of the validator voting power. Validators exchange prevotes and precommits for a block ID before committing that block. The header includes an `app_hash` supplied by the application. In a conventional Cosmos SDK chain this commits to the application stores and supports ICS-23 membership and non-membership proofs. It reflects the state after executing the **previous** block. A packet commitment created in block `100` is therefore reflected in header `101`. The initial header uses the state returned at chain initialization. See the [CometBFT header specification](https://github.com/cometbft/cometbft/blob/main/spec/core/data_structures.md#header).

Under Ouroboros Praos, each slot is an opportunity to produce a block. Each stake pool privately checks a verifiable random function (VRF) against a threshold determined by its relative delegated stake in the epoch-frozen Praos snapshot. A slot can have no eligible pool, one eligible pool, or several. The VRF proof allows other nodes to check eligibility for that slot. See the [Praos glossary](https://ouroboros-consensus.cardano.intersectmbo.org/docs/references/glossary/).

The pool signs its block header with a key-evolving signature (KES) key. After the key evolves and the old signing material is erased, compromising the current key does not allow an attacker to forge signatures for earlier KES periods. For example, a key compromised in period `10` cannot be used to sign a block from period `9`. See the [Cardano key documentation](https://docs.cardano.org/about-cardano/learn/cardano-keys).

These checks authenticate the producer and its slot eligibility under the supplied epoch context. They do not establish that all transactions in the block satisfy the ledger rules. A full node also validates the block body and applies those rules. Neither check supplies a per-height quorum commit from stake pool operators.

An IBC light client has to answer three questions. Who authenticated the block? How likely is the chain to replace it? Which state can a relayer prove against it?

A Tendermint light client starts from a trusted checkpoint and [verifies validator set changes](https://github.com/cometbft/cometbft/blob/v0.38.x/spec/light-client/verification/README.md) within the trusting period. With less than one-third Byzantine voting power, two conflicting blocks cannot both obtain valid commits at the same height. On Cosmos SDK chains the [application commitment](https://docs.cosmos.network/sdk/latest/learn/concepts/store) combines the roots of the individual module stores.

On Cardano two competing forks can both contain valid blocks. A producer's signature alone cannot tell a counterparty which fork will survive. Our light client looks at the blocks that follow to decide when it can accept a proof.

### How the Cardano Light Client Decides Settlement

**A transfer can still be waiting for settlement after `24` blocks.** For example, if only four qualifying pools produced those blocks, the client must wait for another qualifying pool. The v8 and v10 adapters [check all three thresholds](cosmos/cardano-probabilistic-light-client-core/state/observation_receipt.go). They require at least `24` descendant blocks and at least `5` distinct qualifying pools whose combined contribution reaches [`5.11%` of active stake](cosmos/cardano-probabilistic-light-client-core/state/heuristic_policy.go).

A pool [qualifies](cosmos/cardano-probabilistic-light-client-core/state/observation_blocks.go) only if it first registered [more than six calendar months](cosmos/cardano-probabilistic-light-client-core/state/pool_age.go) before the block being settled and produced a block in at least one of the preceding five completed epochs. A newer pool can produce a valid block without contributing to the pool or stake thresholds.

The client counts each qualifying pool once. The stake it counts for that pool can [increase by at most `0.5` percentage points per epoch](cosmos/cardano-probabilistic-light-client-core/state/settlement_credit.go). If a pool's credited share was `0.1%` last epoch and its actual share rises to `2%`, at most `0.6%` counts this epoch. A pool can never contribute more than its actual share. Operators cannot change these thresholds in the Gateway or Hermes.

### What a Cardano State Proof Establishes

Cardano headers [commit to the block body](https://ouroboros-consensus.cardano.intersectmbo.org/docs/references/block_diagrams_of_data/). A counterparty can authenticate a transaction and extract a commitment from an output's datum. For example, the [HostState validator](cardano/onchain/lib/ibc/implementation/host_state_stt.ak) checks the `ibc_state_root` in the replacement output when a transaction updates a channel. [Packet commitments, receipts and acknowledgements](#underlying-cryptography) have separate roots.

Two competing forks can each contain a correct root for their own state. A proof against one root tells us what happened on that fork. The [settlement checks](#how-the-cardano-light-client-decides-settlement) determine when the other chain can act on that proof.

[IOG's 2024 design for Ouroboros Peras](https://www.iog.io/news/ouroboros-peras-the-next-step-in-the-journey-of-cardano-s-protocol-1) describes how voting could accelerate settlement. The client does not use Peras votes. Changing the settlement thresholds would require a separate analysis of the evidence available to the client.

## Asymmetries and Architectural Considerations

### ICS-31 and Asynchronous Cross-Chain Queries

The [Cardano endpoint in Hermes](https://github.com/cardano-foundation/hermes-relayer/blob/3deaa9016230dffaec28646105c9a384452cb54b/crates/relayer/src/chain/cardano/endpoint.rs#L3863-L3873) does not support ICS-31 queries, where a relayer fetches a result and proof directly from the remote chain. Our [Cheqd integration](cardano/gateway/src/api/cheqd-icq.service.ts) sends requests in IBC packets and receives results in acknowledgements, so the counterparty must support [asynchronous queries](cosmos/async-icq-v10/README.md) on `icq-1` channels and allow the requested query.

### Client Upgrade

**Tendermint client on Cardano.** If a Cosmos chain changes its ID from `foo-3` to `foo-4`, the client [requires proof](cardano/onchain/lib/ibc/client/ics-007-tendermint-client/upgrade.ak) that `foo-3` committed to the replacement client and consensus states. This applies even if block heights continue without a reset. Both Cardano deployment modes support this on a fresh deployment. [Testing with real Cosmos SDK proofs and independent review](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/918) remain outstanding.

Hermes submits the upgrade with `hermes upgrade client` when the counterparty halts at the upgrade height. Hermes needs a chain entry and keys for the new chain ID to resume relaying. If the client expires or freezes first, [recovery](docs/state-preserving-redeployment.md#light-client-recovery) requires governance approval, a delay of at least `24` hours and a newer active substitute. The recovered client [adopts the substitute's chain ID and trusting period](cardano/onchain/lib/ibc/client/ics-007-tendermint-client/client_datum.ak). Its other trust parameters must match.

**Cardano client on Cosmos.** The [v8](cosmos/cardano-probabilistic-light-client-v8/upgrade.go) and [v10](cosmos/cardano-probabilistic-light-client-v10/upgrade.go) adapters reject `MsgUpgradeClient`. Cardano IBC has no commitment that authorizes a relayer to replace this client's trusted state.

Cosmos operators can still [upgrade the verifier code](docs/probabilistic-light-client.md#host-chain-software-upgrades) through a coordinated binary upgrade. Keeping the existing client and channels requires the new binary to read the retained state or migrate it. We still need to [verify transfer continuity across released versions](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/629) with packets in flight.

### Channel Upgrade Limitations

An [ICS-20 channel upgrade](docs/channel-upgrades.md) can replace the connection within the same deployment while preserving the channel ID, version, ordering, vouchers and escrow. The existing client must still be able to verify the upgrade and the counterparty must support the `ibc-go` v8 handshake, which [v10 removed](https://github.com/lfdt-ibc/ibc-go/blob/v10.2.0/CHANGELOG.md). We still need to [test the full migration on local v8 and Injective](docs/channel-upgrades.md#before-release) before release.

### Cardano Contract Migration

A [contract migration](docs/state-preserving-redeployment.md#mechanism-and-compatibility) pauses packet settlement and final client updates while the bridge moves its state to the new contracts. If even one escrow output cannot move, the [registry](cardano/onchain/validators/implementation_registry.ak) cannot activate the new contracts. **Once migration begins, governance cannot cancel it or replace the target.** A failed migration can [leave the bridge paused indefinitely](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/1174) while packets time out and clients expire on the other chain.

### ICS-20 Voucher Mint Limits

A single transfer of `10` INJ cannot mint vouchers on Cardano. With `18` decimals it exceeds the [signed 64-bit mint limit](docs/cardano-trace-registry.md#voucher-amounts) of `9,223,372,036,854,775,807` base units per asset per transaction. That is about `9.22` tokens for an 18-decimal asset or `9.22` trillion tokens for a 6-decimal asset.

Cardano [records an error acknowledgement](cardano/onchain/lib/ibc/apps/transfer/packet_batch.ak) for an oversized packet. The sender receives a refund once that acknowledgement is relayed. Split larger amounts into separate transfers before sending. The [same limit applies to voucher returns](packages/cardano-ibc-tx-builder-runtime/src/voucherAmounts.ts) because Cardano may need to mint a refund. Releasing native assets from escrow does not mint vouchers.

### Underlying Cryptography

When a Cosmos SDK chain sends a transfer to Cardano, our Tendermint light client authenticates a header at height `H`. Its `app_hash` commits to the application state after block `H-1`. Cardano checks the ICS-23 proof of the packet commitment against that root.

**Cardano can send a transfer without changing `ibc_state_root`.** The `HostState` UTxO carries that root for records such as clients, connections and channels. Each ICS-20 channel splits packet state across [packet lanes](docs/INVARIANTS.md#packet-lanes-and-funded-transfers). Each lane has its own UTxO with a Merkle root covering packet commitments, receipts and acknowledgements. Cardano validators enforce updates to these roots. The light client on Cosmos uses the port, channel and packet sequence to [select the lane](cosmos/cardano-probabilistic-light-client-core/state/packet_pages.go) and verifies the packet proof against that lane's root.

A relayer can prove that a lane output was created in block `100` even if it was spent in block `105`. Cardano headers contain [no ledger state root](#no-ledger-state-root-in-cardano-block-headers) that lets us check whether the output is still unspent. Starting from a trusted checkpoint, our light client authenticates consecutive headers and [checks the transaction bodies](cosmos/cardano-probabilistic-light-client-core/packet_state_snapshot.go) through the proposed proof height. It follows the `HostState` NFT and the lane tokens as each output is spent and replaced.

Suppose the output from block `100` remains unspent through block `110`. Its root can support a proof at height `110` even if that block contains no IBC transaction. The client uses later headers to check [settlement](#how-the-cardano-light-client-decides-settlement). **The proof height is the Cardano block number whose state the client accepted**, in this case `110`.

[Hermes can proceed after inclusion](https://github.com/cardano-foundation/hermes-relayer/blob/3deaa9016230dffaec28646105c9a384452cb54b/crates/relayer/src/chain/cardano/endpoint.rs#L106-L126) for ICS-20 receives and successful acknowledgements on Cardano. For example, it can submit the next receive while the other chain is still waiting for an accepted Cardano height to verify the first acknowledgement.

### Tendermint Updates Across Transactions

The Gateway first tries to update the Tendermint client in one Cardano transaction using [cached validator set commitments](docs/tendermint-validator-cache.md). The update fit in one transaction in [all 32 benchmark cases](tests/tendermint-cache/evidence/report.json) with a 45-validator target set from Injective. Larger sets and different voting power distributions can require more work.

The Gateway splits verification across transactions when the selected quorum needs more than `45` signatures, the direct verifier cannot handle the evidence or the transaction cannot leave a `5%` margin for size, memory and CPU. Each batch depends on the previous one. **Packets that need the new height must wait for the final transaction to advance the client.** The [staged verifier](cardano/onchain/lib/ibc/client/ics-007-tendermint-client/multitx/types.ak) supports up to `256` validators per set.

The client can [freeze](cardano/onchain/validators/spending_multitx_client.test.ak) if it verifies two conflicting headers. [Recovery](cardano/onchain/validators/recover_client.test.ak) requires authorization and a compatible active substitute client.

### UTXO Contention

Two relayers acknowledging different transfers can still try to spend the same UTxO. The [current deployment](cardano/offchain/src/deployment-plan.ts) uses `16` packet lanes per transfer channel. The [lane number](cardano/onchain/lib/ibc/core/ics-004/packet_lanes.ak) is `sequence % lane_count`. On the same channel, packets `1` and `17` both use lane `1`. If both transactions try to spend the same lane output, only one can succeed. The other relayer must rebuild its transaction against the new output.

Packets `1` and `2` use different lanes, so their acknowledgements can proceed independently. A single relayer can also ask the Gateway to [batch both acknowledgements](cardano/gateway/src/tx/packet-lane.service.ts) in one transaction when both indicate success and their proofs use the same height.

**Sends on the same channel still share a single sequencer UTxO.** It holds the next packet sequence number. The [send builder](packages/cardano-ibc-tx-builder-runtime/src/packetLaneTransactions.ts) can include up to two funded transfers in one transaction. The next batch must spend the sequencer output created by the previous batch even if it uses different lanes.

Returns and refunds on different lanes can still compete for the same [escrow deposit](cardano/onchain/lib/ibc/apps/transfer/liquidity.ak). Client, connection and channel updates also share a single `HostState` UTxO. Ordinary ICS-20 packet transactions read it as a reference input. If an update spends that output first, the pending packet transaction must be rebuilt.

### Dependence on Mithril Stake Certificates

**One missing Mithril stake distribution certificate can halt verification of new Cardano state indefinitely across every channel that uses the affected client.** The client [requires consecutive certified stake distributions](cosmos/cardano-probabilistic-light-client-core/state/mithril_stake.go). If a distribution is never certified, [later certificates cannot fill the gap](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/1347). For example, a transfer of a Cosmos native token to Cardano can time out while the sender's funds remain in escrow. A refund still requires proof that Cardano did not receive the packet.

At bootstrap the operator trusts the initial Cardano checkpoint and [Mithril anchor](docs/probabilistic-light-client.md#mithril-certified-stake). The client checks each epoch's stake distribution against its certificate. It derives the epoch nonce from verified block history and checks producer identities against the pool registry.

After a [software upgrade](cosmos/cardano-probabilistic-light-client-core/README.md#upgrade-an-existing-client), any retained uncertified stake table needs a matching certificate before the client can use it. A certificate that contradicts a previously accepted distribution freezes the client. Freezing cannot reverse transfers that already executed.
