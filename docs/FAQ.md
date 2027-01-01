# FAQ

## What happens if the Cardano contract deployer key is compromised?

The attacker can spend funds held directly by that wallet and exercise the deployer's administrative permissions. The deployer alone cannot enter shutdown. Entry requires the current deployer and the governance quorum with no pending proposal or active migration. It immediately stops new work and starts a grace period of at least 24 hours and at least the governance delay.

Existing packet settlement and voucher returns can continue while their dependencies remain available. Cleanup requires the grace period to pass and the relevant state to be drained. Finalization requires zero live clients, connections and channels and removal of the drained transfer registration. These checks do not settle packets or refund users automatically.

Governance can nominate a replacement deployer through the existing delayed proposal process. Emergency signers can restrict affected operations while governance responds. See [authority and shutdown procedures](state-preserving-redeployment.md).

## What happens if the deployer key is lost?

Ordinary packet traffic and permissionless heartbeats do not need the deployer key. Governance can nominate and activate a replacement after its configured delay. There is no separate backup-key deployment mode. Funds held directly by the lost-key wallet remain inaccessible.

Shutdown is irreversible. Its deadline does not destroy HostState automatically. Remaining settlement paths can continue while their state and scripts remain available. If the deployer key is lost during shutdown, governance can replace the deployer before administrative cleanup resumes.

## Why doesn't HostState use IAVL like Cosmos SDK?

The `HostState` tree uses 64 bits of the key hash to choose a path.
Keys that share a path now coexist in a [collision bucket](../README.md#architecture).
Before adding buckets we [tested IAVL](https://github.com/cardano-foundation/cardano-ibc-incubator/blob/f75ac3992d3b9a0c0a158d491990888205b7ef80/experiments/hoststate-iavl/README.md),
the [versioned tree used by Cosmos SDK](https://github.com/cosmos/iavl/tree/v1.2.2).
At 65,536 keys the two commitment updates for a send used 6.04 million memory
units with IAVL and 3.62 million with the original tree. The signed transaction
shrank from 5,104 to 3,587 bytes. The prototype excluded the other bridge validators.

The Gateway can reconstruct the current tree from the keys and values in any order.
An IAVL root also depends on tree structure and node versions. Rebuilding it
requires a snapshot that preserves both or a replay of the original updates and
version boundaries.

## Where does the bridge store a voucher's denomination trace?

The [CIP-68 reference NFT](cardano-trace-registry.md#worked-example) holds
the full trace. A small registration set lets Cardano verify that each voucher
gets only one reference NFT. Neither belongs in `HostState` because
counterparties verify IBC packet state independently of local asset metadata.

## Why don't all wallets automatically show a friendly voucher name?

A wallet sees a policy ID and a token name that contains a hash. It needs
to resolve the corresponding CIP-68 reference NFT to display the name.

## Can a counterparty verify that a packet receipt exists?

The Go adapters for `ibc-go` v8 and v10 reject receipt membership proofs.
Unordered timeouts use a [proof of absence](engineering-overview.md#keeping-independent-implementations-consistent).
The verifier checks the receipt path against the root for that packet at the requested height.
A receipt prevents a timeout refund even if the acknowledgement arrives late.
See the [receipt encodings](cardano-commitment-codec.md#existing-formats) for the difference between packet lanes and `HostState`.

## Does ICS-20 packet history need pruning?

No. Receipts and acknowledgement hashes remain authenticated by each lane's
fixed-size Merkle root. They do not accumulate in the live datum or consume
receive capacity. Packet lanes have no receipt-pruning operation or recurring
cleanup transaction.

The Gateway reconstructs proofs from canonical Yaci transaction history. Its
SQLite checkpoints are disposable caches. Keep the canonical transaction history
available when restarting or moving a Gateway. Outstanding sends still occupy
live commitment slots until acknowledgement or timeout processing completes.

Interchain-query packets still store receipts and acknowledgements in the channel
datum and use a separate authenticated cleanup operation. The Gateway rejects
pruning requests for the ICS-20 `transfer` port.

## How does Hermes batch funded transfers?

Hermes can submit funded requests on several channels at once. See [packet execution](hermes.md#packet-execution) for concurrency and retry settings.

## What does Mithril certify now?

The [retired client](https://github.com/cardano-foundation/cardano-ibc-incubator/blob/08bb438615cc9c0d6bbb06738aabb760a98df088/docs/mithril-light-client.md) waited for periodic transaction snapshots. The [current client](probabilistic-light-client.md#move-from-mithril) uses Mithril to authenticate each epoch’s stake distribution. The client checks settlement for individual blocks.
