# State-preserving bridge redeployment

A replacement output can need more ADA than its input. New packet lane, retirement and mock module validators allow the wallet to add that ADA while preserving non-ADA assets. Existing deployments keep their original script hashes. These scripts are outside the five roles in [`roleValidators`](../cardano/offchain/src/migration-plan.ts). Plan a drain or a compatible redeployment before changing them.

This implements compatible contract replacement for [issue #462](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/462): new contracts, the same bridge, existing vouchers and outstanding claims. It requires a fresh `cardano-ibc-compatible-v6` governed deployment. Production release remains blocked on the qualifications below.

## Mechanism and compatibility

The bridge separates permanent identity from replaceable spending contracts. An authenticated registry governs the active implementation. HostState, client, connection, channel and transfer/escrow spending contracts can change. Original voucher policies and asset names, state tokens, port/module identities, routes, state formats and proof encodings remain fixed. Supporting packet, proof, session, recovery, trace and metadata scripts retain their original applied bytes. Unsupported changes fail closed.

Governance approves the complete successor configuration, exact addresses including staking credentials, source generation, nonce and compatibility constraints. Approval has an on-chain delay of at least 24 hours. Executors can carry out an approved handover without governance keys, but cannot choose its contracts. Ordinary HostState or transfer-root UTxO turnover does not invalidate the reviewed intent. Authorization resolves their current authenticated tokens, and migration start independently checks the approved inventory and count limits. Incompatible changes require a new review.

Bridge governance uses the withdrawal-authority pattern from [CIP-113's reference implementation](https://github.com/cardano-foundation/cip113-programmable-tokens/blob/369e8c280609208b388c77937dc3a18e02561b0a/validators/upgrade_multisig.ak). An approval transaction includes a zero withdrawal from a fixed script credential. That script authenticates the registry NFT and checks distinct signatures against the registry's M-of-N policy. The registry owns the proposal, nonce, expiry and execution delay. There is one signer configuration. Changing it still requires approval by the old quorum and delayed execution. Graduation changes the bridge admin separately. This is application-level signer governance and does not use Cardano's DRep or SPO voting.

Approval freezes creation of core objects and escrow shards while otherwise permitted existing-object activity continues. Beginning migration moves HostState and pauses ordinary state transitions, including packet settlement and final client updates. Independent session work and historical proof reads remain available. Each subsequent transaction moves one authenticated object or escrow shard while updating the registry. Moves preserve datums, reference scripts, non-ADA assets and at least the original ADA. A separate executor funds fees and additional deposits. Migration does not mint replacement vouchers or reset settlement history.

Sequential counters account for every client, connection and channel. A committed escrow inventory removes each remaining entry only when its actual shard moves. Activation requires complete counters and an empty remaining inventory. It verifies the exact transfer-application registration and corresponding commitment update. Other committed content and pending refund/remint obligations remain intact. Shutdown and retirement are disabled so cleanup cannot bypass this accounting.

Before `Begin`, the executor checks every client cache's identity, payment script credential and required reference script. A valid cache may have a staking credential. Its full address is preserved when its client binding changes during migration. Caches are read again for each client move so preflight does not pin an old UTxO.

The supported counterparty is the repository's ibc-go v8 classic ICS-20 chain with its stake-weighted probabilistic Cardano client. It recognizes the unchanged HostState identity and proof format. Gateway and Hermes follow authenticated address history and retain historical proofs. Generic channel upgrades are unsupported. The same mechanism supports subsequent successors.

Unlike an EVM proxy switch, custody moves between actual spending addresses over multiple transactions. Ordinary traffic pauses during handover. Cancellation is available before migration begins, but there is no general undo afterward. The counterparty continues running, so packets can time out and clients can expire. Governance remains trusted to approve safe code. Preserving assets during migration cannot prevent a malicious successor from stealing later, and faults in immutable policies or the migration mechanism may be unrecoverable.

## Emergency containment

A separately configured emergency quorum can restrict operations before a proposal, during its delay or during migration. `restrict --mask 9` stops packet traffic, settlement, pruning and topology changes and holds migration execution and activation. Mask `15` also stops client maintenance and heartbeat. Mask `1` leaves an approved handover available while traffic remains restricted. Client maintenance and heartbeat remain available under mask `9` outside the migration phase. Read-only proofs remain available.

Containment takes effect on canonical inclusion and is enforced against direct transaction submitters. It cannot undo earlier exploitation or prevent a rollback from removing the restriction. Emergency keys can only tighten restrictions. Permission restoration requires `propose-restoration` with governance signatures followed by `restore` after the unchanged delay. A new restriction revokes a pending permission restoration. Governance can separately use delayed `rotate-emergency` to replace compromised emergency keys while preserving the hold. Repeated restrictions cannot veto that authority-only replacement.

## Operator procedure

Every deployment uses the governed upgradeable model. Supply `MIGRATION_GOVERNANCE_FILE` with explicit signer hashes, quorum, delay and a disjoint emergency signer set. There is no deployment mode switch. The deployer and Gateway reject `IBC_DEPLOYMENT_MODE`. Gateway and SDK manifests require the current `cardano-ibc-compatible-v6` profile. Older deployments need redeployment. Readiness checks still authenticate the canonical registry and implementation addresses.

Initial deployments save their plan and signed transactions in `cardano/offchain/deployments/recovery/journal.json` before broadcasting. Keep that directory and rerun the same deployment command after an interruption. Recovery requires the same wallet, network, governance, protocol parameters and deployment code, checks recorded confirmations against chain history, and resends saved transaction bytes when needed. It does not rebuild an expired or conflicting transaction. Set `DEPLOYMENT_JOURNAL_DIR` to a new directory only when deliberately creating a separate bridge, including a forced Caribic redeployment. Never delete an interrupted deployment's journal to retry it. `DEPLOYMENT_PLAN_OUTPUT` remains an optional inventory export and is not the recovery journal.


## MintLock

On a bridge deployed with the MintLock governance authority, the governance quorum can stop new voucher issuance in either direction. Voucher returns, acknowledgements and refunds can continue whenever migration and emergency rules allow them. A packet already sent from Cardano can still settle on the counterparty. A blocked incoming packet can time out on its source chain.

Governors can also open `/admin` in the dApp. Choose a funded governor wallet and the keys that will sign, then share the link. Every signer reviews the same transaction. If its inputs change or it expires before submission, prepare a new transaction and collect fresh signatures.

From `cardano/offchain` run `deno task shutdown:deployment mint-lock --signers <governor-key-hashes> --out <unsigned.json>`. Supply a funded `MINTLOCK_FEE_ADDRESS` or `MIGRATION_EXECUTOR_SK` and use the same signing procedure as for shutdown. Only the governance quorum and the fee inputs need signatures. To reopen issuance use `propose-mint-unlock` with a fresh quorum vote and then `apply-mint-unlock --out <unsigned.json>` after the governance delay. Another lock vote cancels a pending reopening. Governance can lock during a migration proposal. The lock stays fixed while contracts move and a change to the registry nonce or emergency epoch requires a fresh reopening vote. Entering shutdown permanently supersedes MintLock.

## Governed shutdown

Entering shutdown requires the current deployer and the governance quorum. The registry must be `Ready` with no pending proposal or active migration. Shutdown immediately stops new work. Reclamation waits until a grace period of at least 24 hours and at least the configured governance delay has passed. Existing packet obligations and voucher returns still need to drain before their dependencies can be reclaimed. Shutdown cannot be cancelled.

Run `deno task shutdown:deployment enter --manifest <bridge-manifest.json> --grace-period-ms <milliseconds> --signers <governor-key-hashes> --out <unsigned.json>` to export the exact transaction body. Collect the deployer and quorum signatures before submitting it. The export does not submit a partially signed transaction. After draining and the grace period, use `reclaim-state`, `reclaim-reference-scripts` and `finalize`. Finalization burns the HostState NFT. Governance and client-verifier staking deposits are reclaimed before finalization. The immutable implementation-registry NFT and its minimum ADA remain as the permanent deployment identity. Its one-shot policy does not permit burning that identity.

## Migration procedure

Retain the original manifest, applied policies, full canonical history and reviewed successor blueprint. Use Aiken `1.1.24` and Deno `2.9.6` with locked dependencies. Set `KUPO_URL`, `OGMIOS_URL` and `CARDANO_NETWORK_MAGIC` explicitly. The migration CLI does not load `.env.default`. Submission uses the explicitly supplied `MIGRATION_EXECUTOR_SK`. Ensure the counterparty can catch up and its trust window accommodates the pause. Fund the executor separately for fees, collateral and deposits.

From `cardano/offchain`, inspect and prepare the reviewed plan:

```sh
deno task migrate:deployment inspect --manifest /artifacts/bridge-manifest-v1.json
deno task migrate:deployment prepare --manifest /artifacts/bridge-manifest-v1.json \
  --blueprint /artifacts/reviewed-v2/plutus.json --out /artifacts/migration-v2.json
```

Retain the reported plan digest. `publish` uses `--manifest`, `--plan`, `--outbox` and `--submit` to publish references with the explicitly configured executor. `authorize` uses `--manifest`, `--plan`, `--signers`, `--expires-at`, `--wallet-address` and `--out` to export an unsigned approval for the normal quorum-signing workflow. Expiry is a POSIX millisecond timestamp beyond the approval delay and intended start. A stale approval transaction needs rebuilding and fresh signatures over its exact body.

After approval matures, execute bounded steps:

```sh
deno task migrate:deployment execute --manifest /artifacts/bridge-manifest-v1.json \
  --plan /artifacts/migration-v2.json --outbox /artifacts/v2-outbox \
  --max-steps 20 --submit
```

Use `resume` with the same arguments after interruption. Every step reads canonical registry state, waits for provider inclusion and verifies output adoption. This does not establish irreversible finality or pipeline unconfirmed transactions. The disposable inventory cache verifies its root against the registry and rebuilds after unexpected progress, restart or rollback. Stale or incomplete inventory stops execution. Preserve the outbox and signed revisions, and inspect canonical state before retrying an unresolved submission.

Before activation, use Gateway's `export:migration-witness` command with the original manifest and an output path. It reconstructs and authenticates the transfer-port proof from retained history. Supply that path through `--port-witness` when resuming. After activation, `verify --manifest ... --plan ... --out ...` produces the successor manifest. Update Gateway and Hermes' pinned manifest, then restart them. Recheck historical proofs, old redemption/refund/remint and new traffic on the existing routes. Retain original addresses and history. Repeat from the verified successor manifest for the next migration.

## Executed evidence

The identifiers here are the original execution revisions. Later commit-message cleanup preserved their file trees. Detailed outputs remain in CI artifacts and Git history instead of separate reports in this PR.

At `79dc91f53`, the [populated rehearsal passed](https://github.com/cardano-foundation/cardano-ibc-incubator/actions/runs/35287600121/job/105423347310) on five Cardano producers and a real Cosmos counterparty. Two users, two channels and two escrow shards underwent V1→V2→V3 with genuinely different spending hashes. Existing vouchers worked in both directions, original escrow remained backing, and old receive, acknowledgement, timeout and refund obligations settled. A burned-voucher return reminted its original asset after timeout. New traffic worked afterward.

That run also resumed an interrupted handover and recovered after a real migration transaction was discarded from a minority fork. Final verification rechecked 37 packet receipts and 18 custody transactions. Its [artifact](https://github.com/cardano-foundation/cardano-ibc-incubator/actions/runs/35287600121/artifacts/10529747775) retains scripts, snapshots and receipts. The workflow failed formatting only. The byte-identical formatting revision `41dfd0c5e` [passed checks-only CI](https://github.com/cardano-foundation/cardano-ibc-incubator/actions/runs/35288005940).

Later contract optimizations at `e46111cfe` passed 1,576 Aiken smoke tests, a 261-test broader selection with 27 properties at 1,000 iterations, and 12 guard-removal controls. Compiled tests exercised authorization, containment and restoration, ordinary UTxO turnover, conservation attacks, partial migration and repeated successors. Separate economic models and generated populations broadened coverage, but seeded state and model histories are not two-chain settlement evidence. Its [fresh CI](https://github.com/cardano-foundation/cardano-ibc-incubator/actions/runs/35342732725) failed during population, so current contract artifacts still lack that complete network acceptance.

The evaluator replacement at `0cf9919df` first validated the updated Aiken evaluator against the existing migration measurements. The Gateway and off-chain tools now use the Scalus evaluator provided by Lucid Evolution instead of retaining that vendored build. Regression coverage now verifies the protocol-11 cost table and explicit protocol-11 selection. A fresh populated two-chain acceptance is still required before production qualification.

## Scale, reproduction and release limits

For `C` clients, `L` connections, `H` channels and `N` escrow shards, custody handover requires `C + L + H + N + 3` serialized transactions. Approval and reference publication are additional. The successful devnet took 718 seconds for V2 including rollback and 178 seconds for V3 including interruption, with nine custody transactions each. Governance delay and operational restart are additional. The executor checks provider adoption, not a configured finality depth.

The local emulator completed 512 shards across eight channels in 523 transactions and 23.900 seconds. This measures execution speed, not network recovery time. The cache avoids repeatedly rebuilding the escrow inventory but cannot remove transaction serialization. Measured individual migration steps fit ledger limits. Production-scale downtime, larger real populations and worst-case receive-budget headroom remain unqualified. Existing linked-package dependency conflicts also remain a packaging qualification. The bounded static reviews were not an independent audit.

Run `deno task test:deployment`, `test:migration`, `test:tx-budgets`, `test:consensus-history`, `test:consensus-history-index` and `test:funds:oracles` from `cardano/offchain`. Build distinct successors with [build-migration-successor.py](../scripts/ci/aiken-contract-migration/build-migration-successor.py) and supply `MIGRATION_SUCCESSOR_V2_BLUEPRINT` and `MIGRATION_SUCCESSOR_V3_BLUEPRINT` for repeated deployment tests. The [main CI](../.github/workflows/ci.yml) integrates compiled tests, properties, guard controls and measurements. Dispatch it with `populated_migration=true` for the [five-node/two-chain rehearsal](../.github/workflows/migration-rehearsal.yml). Its fixture keys and clock controls are only for disposable local networks. No mainnet deployment, live authority changes or real user funds were used for these results.

The migration rehearsal uses the same five-producer Yaci DevKit provisioner as Caribic. Run its baseline with `scripts/ci/test-cardano-migration-deployment.py --migration-baseline --pool-aging --epoch-length 432000` and the offset from `scripts/ci/aiken-contract-migration/migration-clock-profile.py`. This fresh fixture uses `k=2160` and `f=0.05`. Its shared clock advances in bounded steps while all five producers and canonical nonce history are checked. Real pool registrations age for more than six calendar months before any foreign IBC client or route is created. A real permissionless heartbeat then supplies a current HostState anchor before client creation. Backdating genesis alone does not qualify a new pool. The verifier rules and authenticated history stay intact. Five-day epochs also allow approval delays to be exercised without changing the contracts. The rollback rehearsal moves four producers to an isolated network while keeping the primary node's Ogmios and Kupo endpoints available. `scripts/ci/test-cardano-deployment.py` remains the ordinary deployment smoke test.

## Light client recovery

The same registry quorum can approve recovery of a frozen or expired Aiken Tendermint client. Create and review an active substitute first. The subject and substitute must already exist at the current client implementation. From `cardano/offchain`, use `deno task migrate:deployment nominate-client-recovery --manifest <bridge-manifest.json> --subject-client-unit <unit> --substitute-client-unit <unit> --signers <governor-key-hashes> --expires-at <milliseconds> --wallet-address <address> --out <approval.json>`. Units include the client policy ID and asset name. The quorum signs the exact exported transaction.

The proposal binds the two client identities and current implementation generation. It shares the existing proposal slot and delay of at least 24 hours with deployer graduation and contract replacement. The substitute may continue normal verified updates while approval matures. Execution checks its current state rather than pinning an old checkpoint.

After the delay, submit the normal Gateway `RecoverClient` request with the approved subject and substitute. Any funded payment-key signer can execute it. The transaction consumes the approval together with HostState and the subject client. It returns the registry to `Ready`. The deployer key cannot authorize recovery by itself. Cancelled, consumed, expired and mismatched approvals fail. The client-maintenance emergency restriction also applies.

Recovery retains the existing checks for a non-active subject and an active newer substitute with compatible parameters. It preserves the subject client identity, consensus history, bridge assets and packet state. It adopts the substitute's verified checkpoint and clears the frozen height. The current deployment profile includes the matching immutable registry and recovery credential. Earlier artifacts must be replaced by a fresh deployment.

## Deployer graduation

The governance quorum can replace the bridge admin after its configured delay. The current deployer has no veto. The successor is an explicit input to the approval transaction.

`nominate-deployer` creates a `NominateDeployer` proposal containing the successor payment key hash, current implementation generation and next registry nonce. The registry requires its fixed authority script to verify the configured quorum through transaction signatories. It records an activation time derived from the approval transaction's upper validity bound plus the existing governance delay, which is at least 24 hours. The proposal has an explicit expiry. It shares the proposal slot with code replacement and governance rotation so those decisions cannot race. Normal bridge operations continue while approval is pending.

`graduate-deployer` consumes the approved registry and the authenticated HostState after the delay and before expiry. Any funded executor can submit it without the outgoing deployer or governors signing again. The registry returns to `Ready`. The consumed approval and monotonic proposal nonce prevent replay. Governance can cancel before execution. After expiry anyone can clear the proposal through the existing cancellation path.

Execution changes the HostState deployer key and increments its version. It preserves the IBC commitment, all counters and live-state counts, port registrations, shutdown status, address, reference script and protected assets. Other bridge objects cannot be spent in the handover transaction. Existing clients, channels, escrow and outstanding voucher obligations remain in place. The old admin loses admin-only operations such as port binding. Heartbeat remains permissionless. The successor does not acquire migration-governance votes. Code migration still requires the configured governance quorum and delay. If the outgoing admin is separately a named governor, graduation does not remove that independent vote. Use the existing governance rotation process to change the voter set.

The new deployer can enter shutdown only with the governance quorum and a Ready registry. Existing emergency restrictions remain in force. Deployer replacement always requires governance approval.

The current `v6` profile includes deployer graduation, quorum client recovery and governed shutdown. Runtime readers reject earlier profiles. Updating a manifest does not upgrade deployed scripts and cannot replace redeployment.

Caribic exposes `deployer nominate-deployer`, `deployer graduate-deployer`, `deployer inspect` and `deployer cancel`. The same actions are available through `scripts/migrate-deployment.ts`. Approval supports unsigned export for collecting governance witnesses. Execution supports the existing durable submission flow.
