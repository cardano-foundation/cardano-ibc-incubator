# Keep Aiken spending addresses stable across upgrades

Decision for [#1177](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/1177). Adopt forwarding for fresh preproduction deployments. Production qualification is still open.

## Why change the upgrade path

Suppose an upgrade has moved HostState and the next transaction cannot move a single escrow shard. The old registry is already in `Moving`. It can neither cancel the upgrade nor return to ordinary packet settlement until the inventory is complete. The previous [operator rehearsal](https://github.com/cardano-foundation/cardano-ibc-incubator/blob/7a44ab3b/docs/state-preserving-redeployment.md) needed 523 serialized transactions after approval for eight channels and 512 shards. Each additional live object added another transaction.

A Cardano spending address commits to a script hash. We can keep that address if the permanent script checks which other script must also run. Cardano evaluates a script withdrawal even when its amount is zero. That gives the selected logic access to the entire transaction and lets it reject a spend.

## Decision

Deploy five permanent [spending guards](../../cardano/onchain/validators/forwarding/guard.ak) for HostState, client, connection, channel and transfer. The one-shot registry NFT identifies the deployment. The registry holds the five fixed addresses and the ordered hashes of five withdrawal scripts. Ordinary transactions reference the registry output and include the zero withdrawals for the roles they spend. The implementations read their inputs and spending redeemers from the same transaction.

The ledger runs one withdrawal per credential. A guard binds it to the exact input reference so two spends cannot reuse one approval. Transfer retirement can spend a root and a shard together. Its withdrawal checks every reference in a unique list of at most two. The guards also enforce the emergency restrictions. Administrative HostState actions keep their own fixed authorization rules.

Governance approves the upgrade mode, exact hashes, source generation, next nonce, unchanged addresses and compatibility commitment. The delay is at least 24 hours. Ordinary operations continue during the delay.

Suppose Cosmos receives ADA just before the delay ends. Cardano still needs the acknowledgement. A standard upgrade keeps the current logic active until that packet settles. At `ready_at` the fixed [packet policy](../../cardano/onchain/validators/packet_lane_batch.ak) stops new outbound ICS-20 sends, including voucher returns. A send must expire strictly before the cutoff. Each new packet must time out within 24 hours of the lower validity bound of its send transaction. The timeout still requires proof from the counterparty.

Anyone can advance the [registry](../../cardano/onchain/validators/implementation_registry.ak) by proving that the next group of up to 16 packet lanes has no outbound commitments. Only sends can add commitments. Each check references the lane NFTs in channel order and advances `checked_lanes` in the pending proposal. Activation reads the authenticated packet configuration and current initialized channel count again. A newly initialized channel extends the scan. The registry is the only script input to each step. Relayers must rebuild transactions referencing a registry output that a checkpoint consumed.

Incoming transfers, acknowledgements, timeouts and cancellation of funded requests remain available subject to emergency restrictions. Unsent requests have no packet commitment. They can still be batched after activation if valid. The counterparty can send throughout the upgrade. Every release must honor existing escrow, vouchers, proofs and incoming packets.

A repair can replace code that prevents settlement. The quorum must approve `Repair` with the same delay. A repair allows outstanding packets and keeps sends open. The executor cannot turn a standard approval into a repair. Both modes activate by referencing the five published scripts without executing either release.

## Recovery and limits

Before activation the quorum can cancel. Anyone can cancel an expired approval. After activation governance can approve a repair or reselect known good code under a new nonce and generation. Even a validator that rejects every spend cannot veto its replacement. The delay still applies. An emergency hold on activation must first be lifted through delayed governance. Recovery depends on a functioning registry, guards, governance quorum and usable reference scripts.

The permanent code is part of the trust boundary. An error in dispatch, registry custody or the fixed authority can require a new deployment. Governance can select unsafe code. A hash identifies a script. Governance must still check how it behaves. Restoring old logic cannot undo an accepted invalid transition or recover lost assets. Review releases against outstanding claims and existing datums before approval. The operator checks the withdrawal accounts separately because publication alone does not register them.

The upgrade preserves datums, tokens, addresses, port commitments and the IBC root. Each release must understand all retained state and the fixed policies and proof formats. Packet lanes, minting policies, operation policies and pinned verification scripts remain fixed. Incompatible changes need a separately designed transition or a fresh deployment. This branch starts fresh with `cardano-ibc-forwarding-v1`. It provides no conversion from earlier deployments.

## Cost and evidence

A [compiled emulator rehearsal](../../scripts/ci/aiken-contract-migration/measure-migration-scaling.ts) with protocol 11 parameters used eight initialized channels and 512 escrow shards. Checking the 128 empty lanes took eight transactions. One more transaction activated the release. All 650 seeded bridge outputs stayed in place. Approval cost 732,911 lovelace. The checks cost 7,295,090 lovelace in total and activation cost 1,574,645 lovelace. The final transaction used 1,115,520 memory units and 495,188,439 CPU steps at 2, 32 and 512 shards.

These figures exclude packet settlement and publishing the release. Each new script normally requires one funding transaction and one reference publication. One transaction can register all new withdrawal credentials. Updating all five roles with eight initialized channels would normally take 21 transactions including approval and activation.

Forwarding also adds work to ordinary spends. Across 32 signed Tendermint cases the maximum memory increased from 15,451,053 to 15,651,844 units. All remained direct with the 5% reserve. Only 23,156 units remained below the 15,675,000 threshold. The maximum fee rose from 2,637,470 to 2,722,408 lovelace. An ordered receive filling packet history grew from 9,343 to 9,587 bytes and from 10,305,060 to 10,760,425 memory units. These are fixture measurements. Keep the signed budget tests as a release check.

The [populated tests](../../cardano/offchain/src/migration-population.test.ts) cover a stale credential, a broken HostState implementation and a subsequent signed client update. The [operator tests](../../cardano/offchain/src/migration.test.ts) exercise separately compiled releases when supplied. This evidence does not establish live node acceptance, rollback behavior or two-chain settlement. Rehearse those before production use.
