# Upgrading the Cardano bridge

An upgrade can change how HostState validates a heartbeat while keeping the HostState output at the same address. A permanent spending guard checks that the transaction also runs the withdrawal script approved in the implementation registry. The same rule applies to clients, connections, channels and the transfer module.

The [architecture decision](adr/1177-aiken-forwarding-upgrades.md) explains the trust assumptions, recovery limits and measured costs. This procedure starts with a fresh `cardano-ibc-forwarding-v1` deployment. The fixed scripts, state codecs and existing claims must remain compatible with each release.

## Emergency containment

A separately configured emergency quorum can restrict operations before or after approval. `restrict --mask 9` stops packet traffic, settlement, pruning and topology changes and blocks contract activation. Mask `15` also stops client maintenance and heartbeat. Mask `1` leaves an approved handover available while traffic remains restricted. Client maintenance and heartbeat remain available under mask `9`. Read-only proofs remain available.

Containment takes effect on canonical inclusion and is enforced against direct transaction submitters. It cannot undo earlier exploitation or prevent a rollback from removing the restriction. Emergency keys can only tighten restrictions. Permission restoration requires `propose-restoration` with governance signatures followed by `restore` after the unchanged delay. A new restriction revokes a pending permission restoration. Governance can separately use delayed `rotate-emergency` to replace compromised emergency keys while preserving the hold. Repeated restrictions cannot veto that authority-only replacement.

## Operator procedure

Every deployment uses the governed upgradeable model. Supply `MIGRATION_GOVERNANCE_FILE` with explicit signer hashes, quorum, delay and a disjoint emergency signer set. There is no deployment mode switch. The deployer and Gateway reject `IBC_DEPLOYMENT_MODE`. Gateway and SDK manifests require the current `cardano-ibc-forwarding-v1` profile. Older deployments need redeployment. Readiness checks still authenticate the canonical registry and implementation addresses.

Initial deployments save their plan and signed transactions in `cardano/offchain/deployments/recovery/journal.json` before broadcasting. Keep that directory and rerun the same deployment command after an interruption. Recovery requires the same wallet, network, governance, protocol parameters and deployment code, checks recorded confirmations against chain history, and resends saved transaction bytes when needed. It does not rebuild an expired or conflicting transaction. Set `DEPLOYMENT_JOURNAL_DIR` to a new directory only when deliberately creating a separate bridge, including a forced Caribic redeployment. Never delete an interrupted deployment's journal to retry it. `DEPLOYMENT_PLAN_OUTPUT` remains an optional inventory export and is not the recovery journal.


## MintLock

On a bridge deployed with the MintLock governance authority, the governance quorum can stop new voucher issuance in either direction. Voucher returns, acknowledgements and refunds can continue whenever emergency rules allow them. A packet already sent from Cardano can still settle on the counterparty. A blocked incoming packet can time out on its source chain.

Governors can also open `/admin` in the dApp. Choose a funded governor wallet and the keys that will sign, then share the link. Every signer reviews the same transaction. If its inputs change or it expires before submission, prepare a new transaction and collect fresh signatures.

From `cardano/offchain` run `deno task shutdown:deployment mint-lock --signers <governor-key-hashes> --out <unsigned.json>`. Supply a funded `MINTLOCK_FEE_ADDRESS` or `MIGRATION_EXECUTOR_SK` and use the same signing procedure as for shutdown. Only the governance quorum and the fee inputs need signatures. To reopen issuance use `propose-mint-unlock` with a fresh quorum vote and then `apply-mint-unlock --out <unsigned.json>` after the governance delay. Another lock vote cancels a pending reopening. Governance can lock during an upgrade proposal. A change to the registry nonce or emergency epoch requires a fresh reopening vote. Entering shutdown permanently supersedes MintLock.

## Governed shutdown

Entering shutdown requires the current deployer and the governance quorum. The registry must be `Ready` with no pending proposal. Shutdown immediately stops new work. Reclamation waits until a grace period of at least 24 hours and at least the configured governance delay has passed. Existing packet obligations and voucher returns still need to drain before their dependencies can be reclaimed. Shutdown cannot be cancelled.

Run `deno task shutdown:deployment enter --manifest <bridge-manifest.json> --grace-period-ms <milliseconds> --signers <governor-key-hashes> --out <unsigned.json>` to export the exact transaction body. Collect the deployer and quorum signatures before submitting it. The export does not submit a partially signed transaction. After draining and the grace period, use `reclaim-state`, `reclaim-reference-scripts` and `finalize`. Finalization burns the HostState NFT. The operator checks every staking deposit before finalization. This includes releases that were cancelled or never proposed. The recovery script authorizes separate refund transactions when the original deposits differ. Its registration must stay live until those transactions finish. The immutable implementation-registry NFT and its minimum ADA remain as the permanent deployment identity. Its one-shot policy does not permit burning that identity.

## Upgrading validator logic

From `cardano/offchain` use the complete operator manifest. The public discovery response omits the applied deployment baseline. Keep the reviewed blueprint, plan digest and shared transaction outbox for the release.

```sh
deno task migrate:deployment inspect --manifest "$MANIFEST"
deno task migrate:deployment prepare --manifest "$MANIFEST" \
  --blueprint "$BLUEPRINT" --out "$PLAN"
deno task migrate:deployment publish --manifest "$MANIFEST" \
  --plan "$PLAN" --outbox "$OUTBOX" --submit
deno task migrate:deployment authorize --manifest "$MANIFEST" \
  --plan "$PLAN" --signers "$GOVERNORS" --expires-at "$EXPIRY_MS" \
  --wallet-address "$FEE_ADDRESS" --out "$UNSIGNED_APPROVAL"
```

Use the configured `MIGRATION_EXECUTOR_SK` for submissions. `publish` updates the operator manifest in place. It records the reference for each candidate before it registers any new withdrawal credentials. Keep using that manifest for shutdown even if you cancel or abandon the release. If publication stops midway, repeat it with the same manifest, plan and outbox. The command reuses existing publications.

Review the upgrade mode, ordered role hashes and compatibility commitment before signing. Supply comma-separated governor payment key hashes and an expiry in Unix milliseconds beyond the approval delay. Collect the required signatures on the exported body and submit it. A wallet that can satisfy the quorum can use `--submit` directly.

The default mode is `Standard`. When the delay ends at `ready_at` the bridge stops new outgoing ICS-20 packets automatically. Keep relayers running so incoming transfers, acknowledgements and timeout refunds continue. Owners can cancel funded requests that have not been batched. New outbound packets have a maximum lifetime of 24 hours from the lower validity bound of the send transaction. A stalled counterparty can still prevent a timeout proof.

After `ready_at` any funded executor can run `activate`. With `--submit` the command checks up to 16 lanes per transaction and activates once every initialized channel has been checked. If a lane still has commitments, settle the reported packets and rerun the command. Without `--submit` each invocation exports only the next unsigned transaction. Submit it before requesting another. Use `inspect` to see `checked_lanes` in the pending proposal.

```sh
deno task migrate:deployment activate --manifest "$MANIFEST" \
  --plan "$PLAN" --outbox "$OUTBOX" --submit
deno task migrate:deployment verify --manifest "$MANIFEST" \
  --plan "$PLAN" --out "$NEXT_MANIFEST"
```

If interrupted, inspect the registry and repeat the same command with the same plan and outbox. Activation recognizes an already installed target. Keep the verified manifest for the next release and for shutdown. Gateway resolves current implementations from the live registry. After activation, export the verified public manifest and reload it in Hermes. Hermes checks each forwarding withdrawal against the five implementation hashes and reference inputs pinned in that manifest. A relayer using the previous release will reject transactions that spend a changed role. Rebuild any pending transaction that referenced an older registry output.

Governance can cancel before activation. After `expires_at` anyone can submit `cancel`. Expiry alone leaves the send restriction in place until cancellation. Cancellation clears the lane checks and leaves the current implementation active.

If broken logic prevents settlement, cancel the standard proposal and prepare a new plan with `--mode repair`. Pass `--mode repair` to `authorize` as well. This explicitly approves activation with outstanding packets after the same quorum and delay. The repair leaves sends open subject to emergency restrictions. The new logic must handle those packets and all existing claims. Activation cannot undo earlier state changes.

## Light client recovery

The same registry quorum can approve recovery of a frozen or expired Aiken Tendermint client. Create and review an active substitute first. The subject and substitute must already exist at the client guard address. From `cardano/offchain`, use `deno task migrate:deployment nominate-client-recovery --manifest <bridge-manifest.json> --subject-client-unit <unit> --substitute-client-unit <unit> --signers <governor-key-hashes> --expires-at <milliseconds> --wallet-address <address> --out <approval.json>`. Units include the client policy ID and asset name. The quorum signs the exact exported transaction.

The proposal binds the two client identities and current implementation generation. It shares the existing proposal slot and delay of at least 24 hours with deployer graduation and contract replacement. The substitute may continue normal verified updates while approval matures. Execution checks its current state rather than pinning an old checkpoint.

After the delay, submit the normal Gateway `RecoverClient` request with the approved subject and substitute. Any funded payment-key signer can execute it. The transaction consumes the approval together with HostState and the subject client. It returns the registry to `Ready`. The deployer key cannot authorize recovery by itself. Cancelled, consumed, expired and mismatched approvals fail. The client-maintenance emergency restriction also applies.

Recovery retains the existing checks for a non-active subject and an active newer substitute with compatible parameters. It preserves the subject client identity, consensus history, bridge assets and packet state. It adopts the substitute's verified checkpoint and clears the frozen height. The current deployment profile includes the matching immutable registry and recovery credential. Earlier artifacts must be replaced by a fresh deployment.

## Deployer graduation

The governance quorum can replace the bridge admin after its configured delay. The current deployer has no veto. The successor is an explicit input to the approval transaction.

`nominate-deployer` creates a `NominateDeployer` proposal containing the successor payment key hash, current implementation generation and next registry nonce. The registry requires its fixed authority script to verify the configured quorum through transaction signatories. It records an activation time derived from the approval transaction's upper validity bound plus the existing governance delay, which is at least 24 hours. The proposal has an explicit expiry. It shares the proposal slot with code replacement and governance rotation so those decisions cannot race. Normal bridge operations continue while approval is pending.

`graduate-deployer` consumes the approved registry and the authenticated HostState after the delay and before expiry. Any funded executor can submit it without the outgoing deployer or governors signing again. The registry returns to `Ready`. The consumed approval and monotonic proposal nonce prevent replay. Governance can cancel before execution. After expiry anyone can clear the proposal through the existing cancellation path.

Execution changes the HostState deployer key and increments its version. It preserves the IBC commitment, all counters and live-state counts, port registrations, shutdown status, address, reference script and protected assets. Other bridge objects cannot be spent in the handover transaction. Existing clients, channels, escrow and outstanding voucher obligations remain in place. The old admin loses admin-only operations such as port binding. Heartbeat remains permissionless. The successor does not acquire migration-governance votes. Code migration still requires the configured governance quorum and delay. If the outgoing admin is separately a named governor, graduation does not remove that independent vote. Use the existing governance rotation process to change the voter set.

The new deployer can enter shutdown only with the governance quorum and a Ready registry. Existing emergency restrictions remain in force. Deployer replacement always requires governance approval.

Caribic exposes `deployer nominate-deployer`, `deployer graduate-deployer`, `deployer inspect` and `deployer cancel`. The same actions are available through `scripts/migrate-deployment.ts`. Approval supports unsigned export for collecting governance witnesses. Execution supports the existing durable submission flow.
