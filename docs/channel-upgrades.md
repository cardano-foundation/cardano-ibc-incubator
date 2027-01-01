# Channel upgrades

This implements [issue #631](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/631): an ICS-04 channel upgrade that moves a Cardano ICS-20 transfer channel to a replacement connection. The channel keeps its identifiers, ordering and version, so vouchers, escrow and denomination traces stay valid. Packets in flight settle before the switch. It requires a fresh deployment of the Cardano contracts and the probabilistic Cardano light client of this release on the counterparty.

## Scope

| Change or situation | Cardano |
| --- | --- |
| Replace the channel's connection | Supported |
| Change version or ordering | Rejected |
| Non-transfer ports | Rejected |
| ibc-go v8 counterparty | Supported, with this release's Cardano light client |
| ibc-go v10 counterparty | Unsupported, v10 removed channel upgrades |
| Proposal initiated by Cardano | Supported |
| Proposal initiated by the counterparty | Supported once Cardano proposes too (crossing hellos) |
| Height-based upgrade timeout | Rejected, Cardano uses timestamps |

These state and voucher guarantees apply to a channel within the same deployment. A fresh deployment does not inherit the old deployment's escrow or vouchers. Preserving those across deployments requires a separately authenticated asset and state migration. The Gateway and standalone runtime require manifest schema 6 and reject older full channel datums clearly. Legacy channel commitment decoding in the Go verifier does not make an older full datum compatible with this runtime.

The connection is the part of a channel that names its light clients. Replacing it is how a channel survives the replacement of a client that cannot be recovered or upgraded in place.

## Protocol

Cardano follows `ibc-go` v8.7.0 with these differences:

- **The deployment authority chooses Cardano's connection.** INIT requires the signature of the HostState `deployer`. TRY only answers a counterparty proposal that crosses Cardano's own, so a relayer never picks the connection. Every other step is permissionless.
- **Steps fail instead of writing error receipts.** Where `ibc-go` would answer TRY, ACK or CONFIRM with an error receipt, the Cardano transaction fails. CANCEL and TIMEOUT restore the channel and write a receipt as `ibc-go` does, and so does an INIT that replaces an unflushed proposal.
- **Cardano opens after its counterparty.** `ibc-go` v8.7.0 compares the wrong connection IDs when deciding whether a counterparty already opened, so a FLUSHCOMPLETE counterparty can still time out after Cardano opened. Cardano's OPEN requires the counterparty to be OPEN on its replacement connection, and Cardano's TIMEOUT compares the counterparty's own hop.
- **Flushing is certified per packet lane.** See below.

Every proof, including OPEN's, is verified through the channel's current connection, so the client being replaced authenticates the handover. Cardano commits the upgrade and the latest error receipt under the `ibc-go` paths `channelUpgrades/upgrades/...` and `channelUpgrades/upgradeError/...`.

Closing proofs carry the counterparty's upgrade sequence (`counterparty_upgrade_sequence` in `MsgChannelCloseConfirm` and `MsgTimeoutOnClose`). An authority cancel on one end leaves the two ends at different sequences.

## Flushing and replay protection

Transfer packets live in the channel's packet lanes, not in the channel datum. When Cardano starts flushing (TRY, or ACK on an open channel), the upgrade records the send sequencer's next sequence. New sends need an open channel, so this boundary is exact. The upgrade timeout is the transaction's upper validity bound plus the proposal's timeout period, which must be between one hour and 30 days. TRY and ACK that start flushing require finite validity bounds no more than one timeout period apart. The ledger includes the transaction within those bounds, so the stored deadline is at most two timeout periods after inclusion.

While flushing, Cardano still settles acknowledgements and timeouts of its own packets. Once the counterparty's upgrade is recorded, Cardano receives only packets below the counterparty's `next_sequence_send`, which the counterparty sent before its upgrade. FLUSH certifies that lanes hold no commitments, in order and without a proof. The channel reaches FLUSHCOMPLETE once every lane is certified and the counterparty's upgrade is recorded. Its transaction must end strictly before the counterparty's deadline. The last incremental FLUSH checks this again. At or after that deadline the channel stays FLUSHING and the authority can cancel it or the relayer can process a counterparty error receipt. An OPEN that follows timely flush completion remains possible after the deadline. The Gateway certifies up to eight drained lanes per transaction.

OPEN sets the channel's receive start to the counterparty's `next_sequence_send`. Packets below it settled on the old connection and are rejected afterwards, which `ibc-go` also does.

Upgrade transactions may spend only the channel, HostState and key-locked inputs, and mint only their markers. They cannot move escrow, vouchers or other IBC state.

`CLOSED` is terminal. Close-confirm preserves any pending upgrade and its `HostState` commitment as inert history. Cancellation and every restoration path accept only `OPEN`, `FLUSHING` or `FLUSHCOMPLETE`. They cannot reopen a closed channel.

Authority cancellation captures the operator's observed `upgrade_sequence`. The Gateway checks that precondition and Hermes checks it again against the independently resolved channel input before signing. A newer attempt requires a fresh request. Receipt-backed cancellation follows the authenticated counterparty receipt instead.

## Planned migration

1. Create replacement clients and open a replacement connection between the two chains with the usual handshake. Its Cardano end must support unordered channels. Both clients must be active. Hermes checks both replacement endpoints before TRY and again before the first OPEN. Cardano authenticates its replacement client at INIT and before completing flushing.
2. Propose the upgrade on Cardano. The Cardano deployment authority signs INIT, so Hermes must run with the HostState deployer's key:

   ```shell
   hermes tx chan-upgrade-init --chain <cardano-chain> --channel channel-0 \
     --connection <replacement-connection> --timeout-period-ms 86400000
   ```

   The timeout period is how long the counterparty has to open once Cardano starts flushing, from one hour to 30 days. Hermes retains the requested fields and the queried upgrade sequence. Its signer checks them against the transaction and the independently resolved channel input before signing. If the proposal changes during construction the request must be made again.
3. Hermes completes the handshake: TRY on the counterparty, ACK on Cardano, then CONFIRM or ACK on the counterparty. While Cardano flushes, Hermes certifies its drained packet lanes. Once both ends finish flushing, it opens the counterparty first and then Cardano. Each step can also be sent by hand with `hermes tx chan-upgrade-try`, `-ack`, `-confirm`, `-open` and `hermes tx chan-upgrade-flush --chain <cardano-chain> --channel channel-0`.
4. If the handshake stalls, the authority can cancel on Cardano before it finishes flushing with `hermes tx chan-upgrade-authority-cancel --chain <cardano-chain> --channel channel-0`. After the upgrade timeout, anyone can submit TIMEOUT with a proof of the counterparty channel (`hermes tx chan-upgrade-timeout`). Either writes an error receipt, and Hermes then cancels on the counterparty.

A counterparty-initiated upgrade also needs Cardano's INIT with matching fields. Hermes then sends TRY to Cardano. If a replacement client becomes unusable before flush completion the channel stays on the original route and can be cancelled. After one endpoint opens the relayer preserves the pending handshake and completes the other endpoint. It does not revert an already switched endpoint. Replacement client recovery or refresh can then restore packet availability.

Existing packet workers refresh both channel routes at explicit heights. They adopt replacement connection and client IDs only when the two connection ends agree. A partial cutover or failed query leaves their queued events intact for retry. Queued messages are rebuilt with the replacement connection delay before the worker uses the new route.

Upgrade discovery uses the same proof height as the channel query. Only the Gateway's explicit absent-upgrade response means there is no upgrade. Outages and malformed or stale responses fail discovery and are retried through the normal relayer query path. Channel health disables sending while flushing. It reports certified lanes, remaining commitments, retained acknowledgements and counterparty wait status separately.

## Costs

`report:tx-budget-models` measures isolated validators and excludes the verify-proof mint. Those figures do not establish capacity for complete signed upgrade transactions. A release still needs measurements of the exact Gateway transactions with all scripts and witnesses. This includes paired TRY/ACK/CONFIRM proofs, TIMEOUT/CANCEL and an eight-lane FLUSH. The supported historical proof size and lane count must come from those measurements and the intended destination application's limits.

`npm run --prefix cardano/gateway test:channel-upgrade-integration` builds TRY, ACK and CONFIRM through the Gateway services and evaluates the HostState, channel, upgrade operation and proof verifier together. It signs and submits the valid transactions and rejects corrupted siblings, swapped proofs and changed proof values during compiled evaluation. Required CI retains their signed sizes and total execution units. These isolated fixtures use two-leaf IAVL proofs at the current client checkpoint and do not establish historical proof capacity or the full application release gate.

`scripts/ci/aiken-contract-migration/measure-channel-upgrade.cjs` records a signed envelope from an authenticated canonical block. It counts all declared execution units and records the proof envelope, historical witness and reference inputs. Ledger acceptance establishes that the actual scripts stayed within those declared bounds. The reported size retains the encoded transaction members and reconstructs their outer envelope. Measurements are still required for every release case above.

## Before release

Release remains blocked until a composed migration passes on local v8 and the exact intended Injective application. The gate must exercise both initiation directions, multiple packet lanes, pending acknowledgements and timeouts, an unsent funded intent, circulating vouchers, cancellation, timeout, restarts during flushing and after counterparty OPEN, and C0→C1→C2. It must demonstrate original backing and asset identities, routing through the replacement clients and connections, replay rejection and route adoption by existing workers. The v8 simulated-state application tests and Gateway construction tests do not replace this gate.

The owned-runtime helpers `capture-channel-migration.cjs` and `channel-migration-intent.ts` retain observations of the actual lanes, backing and an unsent funded intent. Their unit tests establish the evidence checks. They do not establish that the complete migration has passed.

A fresh Cosmos v8 chain started by `migration-runtime.py` allows 24 hours for channel upgrades so the relayer can restart while packets are flushing. Existing chains keep their current parameters. The funded transfer has a separate 12-hour timeout so it stays within Cardano's one-day send limit.

## Reusing a mature Cardano network

Advancing the clock through 46 epochs can leave a network only a few hundred blocks deep. Mithril needs a completed immutable file before it can certify stake. The [network preparation workflow](../.github/workflows/prepare-migration-network.yml) lets the five pools forge in epoch zero until the aggregator and both signers have that history. Four consecutive jobs each allow up to four hours. Each resumes the same chain. The last job advances through the epochs and waits for signer registrations, nonces and certificates at each boundary.

Run **Prepare the migration rehearsal network** manually on `main` once. The [populated rehearsal](../.github/workflows/migration-rehearsal.yml) uses the latest successful manual run on `main`. Prepare it again if the artifact expires after 30 days or the network configuration changes. Pull requests exercise a shorter save and restore across two runners. That check leaves the network in epoch zero and cannot supply a rehearsal checkpoint.

To do the same locally, use the [rehearsal dependencies](../.github/workflows/migration-rehearsal.yml) and run these commands from the repository root. Use a new output directory for every command. The first command can take most of a day.

```sh
network=scripts/ci/aiken-contract-migration/migration_network.py
python3 "$network" warm --out .deployment-smoke/warm
python3 "$network" certify --checkpoint .deployment-smoke/warm --out .deployment-smoke/certified
python3 "$network" deploy --checkpoint .deployment-smoke/certified --out .deployment-smoke/baseline
```

Use `warm --seconds 14400` to stop after four hours. Resume with `warm --checkpoint <previous-output> --out <new-output>` until the nodes have completed immutable files. Each checkpoint contains disposable pool keys, Docker images and databases. Restore only trusted checkpoints on the same platform. Keep the original network stopped while reusing its ports.

Each `deploy` starts a separate project at the saved network time. It checks the original chain point and both Mithril certificates before deploying the selected blueprint. Use `networkRuntime` and `artifacts` from the new `result.json` for `test-populated-migration.py`. That driver starts Cosmos and checks that the new bridge and counterparty have no foreign clients, connections or channels. The light client still verifies the certificates when Hermes creates the connection.

Older checkpoints that include a deployment can still be restored with [the original restore command](../scripts/ci/aiken-contract-migration/restore-migration-checkpoint.py). They require the original images locally. Use `--network-only` and a new deployment directory when the contracts change.
