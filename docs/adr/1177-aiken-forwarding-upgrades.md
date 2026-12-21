# Keep Aiken spending addresses stable across upgrades

Decision for [#1177](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/1177). Adopt forwarding for fresh preproduction deployments. Production qualification is still open.

## Why change the upgrade path

Suppose an upgrade has moved HostState and the next transaction cannot move a single escrow shard. The old registry is already in `Moving`. It can neither cancel the upgrade nor return to ordinary packet settlement until the inventory is complete. The previous [operator rehearsal](https://github.com/cardano-foundation/cardano-ibc-incubator/blob/7a44ab3b/docs/state-preserving-redeployment.md) needed 523 serialized transactions after approval for eight channels and 512 shards. Each additional live object added another transaction.

A Cardano spending address commits to a script hash. We can keep that address if the permanent script checks which other script must also run. Cardano evaluates a script withdrawal even when its amount is zero. That gives the selected logic access to the entire transaction and lets it reject a spend.

## Decision

Deploy five permanent [spending guards](../../cardano/onchain/validators/forwarding/guard.ak) for HostState, client, connection, channel and transfer. The one-shot registry NFT identifies the deployment. The registry holds the five fixed addresses and the ordered hashes of five withdrawal scripts. Ordinary transactions reference the registry output and include the zero withdrawals for the roles they spend. The implementations read their inputs and spending redeemers from the same transaction.

The ledger runs one withdrawal per credential. A guard binds it to the exact input reference so two spends cannot reuse one approval. Transfer retirement can spend a root and a shard together. Its withdrawal checks every reference in a unique list of at most two. The guards also enforce the emergency restrictions. Administrative HostState actions keep their own fixed authorization rules.

Governance approves the exact hashes, source generation, next nonce, unchanged addresses and compatibility commitment. The activation window starts after the governance delay of at least 24 hours. Anyone can then submit one [registry transaction](../../cardano/onchain/validators/implementation_registry.ak) referencing all five published scripts. The registry is its only script input. Neither the previous nor the incoming implementation runs. Approval leaves ordinary work available. A transaction built against an output consumed by approval or activation must be rebuilt.

## Recovery and limits

Before activation the quorum can cancel. Anyone can cancel an expired approval. After activation governance can approve a repair or reselect known good code under a new nonce and generation. Even a validator that rejects every spend cannot veto its replacement. The delay still applies. An emergency hold on activation must first be lifted through delayed governance. Recovery depends on a functioning registry, guards, governance quorum and usable reference scripts.

The permanent code is part of the trust boundary. An error in dispatch, registry custody or the fixed authority can require a new deployment. Governance can select unsafe code. A hash identifies a script. Governance must still check how it behaves. Restoring old logic cannot undo an accepted invalid transition or recover lost assets. Review releases against outstanding claims and existing datums before approval. The operator checks the withdrawal accounts separately because publication alone does not register them.

The upgrade preserves datums, tokens, addresses, port commitments and the IBC root. Each release must understand all retained state and the fixed policies and proof formats. Packet lanes, minting policies, operation policies and pinned verification scripts remain fixed. Incompatible changes need a separately designed transition or a fresh deployment. This branch starts fresh with `cardano-ibc-forwarding-v1`. It provides no conversion from earlier deployments.

## Cost and evidence

In a [compiled emulator rehearsal](../../scripts/ci/aiken-contract-migration/measure-migration-scaling.ts) with protocol 11 parameters, approval and activation left 522 seeded outputs untouched at eight channels and 512 shards. Activation used 779,668 memory units and 357,173,976 CPU steps at 2, 32 and 512 shards. At 512 shards approval cost 685,618 lovelace and activation cost 1,478,686 lovelace. The 1,563-byte activation replaced the 523-step handover. Each new script normally requires one funding transaction and one reference publication. Once the operator manifest records the references, one transaction registers all new credentials. Updating all five roles normally takes 13 transactions including approval and activation.

The cost moves to ordinary spends. Across 32 signed Tendermint cases the maximum memory increased from 15,451,053 to 15,651,844 units. All remained direct with the 5% reserve. Only 23,156 units remained below the 15,675,000 threshold. The maximum fee rose from 2,637,470 to 2,722,408 lovelace. An ordered receive filling packet history grew from 9,343 to 9,587 bytes and from 10,305,060 to 10,760,425 memory units. These are fixture measurements. Keep the signed budget tests as a release check.

The [populated tests](../../cardano/offchain/src/migration-population.test.ts) cover a stale credential, a broken HostState implementation and a subsequent signed client update. The [operator tests](../../cardano/offchain/src/migration.test.ts) exercise separately compiled releases when supplied. This evidence does not establish live node acceptance, rollback behavior or two-chain settlement. Rehearse those before production use.
