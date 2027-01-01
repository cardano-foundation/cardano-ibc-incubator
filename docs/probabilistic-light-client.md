## Probabilistic Light Client Design

This design describes the planned `v1.0.0` releases of the shared core and the adapters for ibc-go v8 and v10. To test it in a host application, use the matching adapter and core revisions in the [ibc-go v8](../cosmos/cardano-probabilistic-light-client-v8/README.md#test-v100) or [ibc-go v10](../cosmos/cardano-probabilistic-light-client-v10/README.md#test-v100) installation instructions.

For implementation details see [snapshot storage](#snapshot-storage), [bounded verification](#bounded-verification) and [resource limits](#resource-limits). To recover an existing client, follow the [operator runbook](probabilistic-client-recovery.md#injective-operator-runbook).

Author: Julius Tranquilli, https://github.com/jtranq

Date: April 7, 2026

I would describe "the Cardano light client problem" in 2026 as:

You can have at most two of these three:

1. fast acceptance
2. no external trust
3. no native consensus verification

i.e, If you insist on fast acceptance and do not want to implement native Cardano verification on Cosmos, then you are left with some form of external trust. So that means your options are:

1. trust Mithril,
2. trust your own small committee / pinned operators,
3. or trust a single Gateway / operator.

The probabilistic light client is implemented as client type `08-cardano-probabilistic`. It replaced the Mithril light client, client type `08-cardano-mithril`, which has been removed. This model is not a fast finality model or anything of that nature, rather it tries to heuristically attain faster IBC settlement by making certain risk tradeoffs via a heuristic notion of Cardano settlement. The exact parameters and thereby strength of the heuristic are tunable, and some are epoch context dependent.

The Mithril light client was effectively non-viable from a UX perspective. Under the cadence assumptions evaluated before that client was retired, simple IBC swaps or transfers could take hundreds of Cardano blocks.

Comparing this model to the Mithril-based light client is not just a question of "faster means weaker." A large factor in the security of the Mithril model is network participation, which is time-varying and must be supported by dated measurements rather than assumed as a constant. We can imagine comparing two assertions like the following:

A) A randomly selected subset selected out of a pool of a fixed + hard, proportion of the network agree on the ledger view at a height H, so we consider it "final"

Note: by fixed + hard, I don't mean it can't increase, I mean it is not a tunable parameter, we can't control network participation.

or

B) A block that is `x` blocks deep, has been built on top of by at least `y` different stakepools representing at least `z`% of the overall network stake is considered "final".

Mithril certifies the stake distribution for each epoch. Once the client has that certificate, it applies the configured settlement thresholds to individual blocks.

**The client treats a Cardano block as acceptable once a certain number of later Cardano blocks have been built on top of it, by a sufficiently diverse, and sufficiently large set of stake pools.**

The resulting decision is represented as a score plus hard acceptance thresholds, and that accepted block is then used as the height at which the Cardano `HostState` commitment root is authenticated for IBC.

This client is NOT equivalent to BFT finality, and it is NOT equivalent to a Tendermint-style light client. It is certainly a superior solution in terms of UX, but it does not currently offer a trust story comparable to a portable certification path like Mithril. Today it should be understood as a deterministic settlement heuristic over node-sourced Cardano block witnesses: the verifier now rejects malformed or internally inconsistent block witnesses and performs meaningful native-ish checks, but canonical history still comes from one configured node/Ogmios observer view.

It implements an IBC 02-client shape in the `ibc-go` v10 sense, meaning:

- custom `ClientState`
- custom `ConsensusState`
- custom `Header`
- custom misbehaviour type
- Cosmos-side light client module registration
- Hermes-side type plumbing
- Gateway support for latest height / new client / header queries

But the security model is still probabilistic and not based around finality. If the heuristic accepts Cardano history that is later reorganized out of the canonical chain, that is a safety failure for an IBC integration: standard IBC assumes accepted consensus history is not invalidated and has no mechanism to rewind counterparty state that already acted on that proof. To be clear, that is not something Mithril solved either. So at the time of writing, this should be understood as an experimental fast-settlement client, which could at some point be tuned further closer to finality, but not as “true Cardano finality”. When Cardano finality times do reach <5 minutes, this style of light client should be well positioned to benefit from that.

## Move from Mithril

The Mithril client was previously the main Cardano IBC client in this repo because Mithril provides a portable cryptographic artifact that the counterparty chain can verify on-chain, and it's also an inherently quorum attested mechanism which is useful for our purposes.

The downside is latency, Mithril certification lags the Cardano tip and is produced at a cadence that is acceptable for checkpointing and fast bootstrap, but bad for IBC UX.

The probabilistic client explores a different tradeoff:

- lower latency
- acceptance based on raw Cardano chain history plus a stake-weighted heuristic

That tradeoff comes with some weaker semantics:

- no cryptographic "finality" certificate (a mithril certificate is not finality)
- accepted Cardano history later being reorganized out would be a safety failure for an IBC integration, not a recoverable IBC event
- a weaker trust anchor than Mithril, because acceptance is based on a heuristic over block history and stake observations rather than a Mithril certificate chain
- more operational dependence on the quality of the block-history and epoch-stake data source

## High-Level Model

The model starts with an anchor block at height `H`. The client then looks at a contiguous descendant window of later Cardano blocks at heights `H+1`, `H+2`, ..., `H+k`.

For those descendants, the client computes:

- descendant depth
- number of distinct slot leaders / stake pools that produced descendants
- qualified unique stake weight of those pools, using a trusted epoch stake snapshot
- whether those producing pools were first registered more than six calendar months before the anchor

The block at `H` is accepted only if all configured thresholds are met:

- threshold depth
- threshold qualified unique pools
- threshold qualified unique stake basis points
- rolling pool first-registration cutoff

The settlement thresholds are embedded in the light-client module:

- `threshold_depth = 24`
- `threshold_unique_pools = 5`
- `threshold_unique_stake_bps = 511`

These defaults are not special from a consensus perspective, but they are consensus-critical for this light client implementation. They are not supplied by the Gateway and are not serialized into `ClientState`.

Acceptance requires every threshold to pass. Descendant depth, qualifying producer count and aggregate qualified stake remain the diagnostics. The serialized `security_score_bps` field and legacy event attribute are deprecated compatibility values. Newly accepted observations retain the historical value of `10000`. It is not a confidence measure and does not affect acceptance. Existing stored values are preserved. Field number `7` remains allocated and must be reserved if the field is removed in a future schema change.

Pool age eligibility uses a rolling six-calendar-month minimum. A descendant producer counts toward qualified unique pools and qualified unique stake only if its authenticated first registration is strictly before the verified anchor's time minus six calendar months. The subtraction uses UTC and preserves the time of day. If the target month lacks the anchor's day, it uses that month's last day. For example, an anchor on August 31, 2026 uses February 28, 2026 as the cutoff. A registration exactly at the cutoff does not qualify. The cutoff stays fixed for all descendants of that anchor. Replay and historical challenges use that historical anchor rather than the host clock or the latest checkpoint.

Gateway and the shared Go core calculate the same cutoff from the anchor and network timing. This allows newer pools to become eligible after waiting six months. It also allows an attacker to register identities in advance and wait out the age requirement. The rule does not authenticate claimed stake amounts. Total active stake remains the denominator for settlement credit. Missing authenticated registration data grants no qualification. The age requirement changes settlement credit rather than native block validity.

Before encoding an epoch rollover, Gateway resolves missing registration ages for every pool in the new stake table through its configured history provider. This includes pools that did not produce any observed block. An unavailable registration still prevents the header from being served.

For settlement in epoch `e` the producer must also have produced at least one verified block in one of the five completed epochs `e-5` through `e-1`. Both the qualified-pool count and its stake credit require this history. A block produced in the current epoch cannot qualify its producer for that epoch. Native header validity continues to use the registered identity and submitted election stake regardless of this settlement qualification.

The client stores five completed-epoch bits and a separate current-epoch flag for each recently observed producer. Bit `0` represents `e-1` and bit `4` represents `e-5`. Only authenticated bridge blocks and anchors incorporated into a committed checkpoint set these observations. Production is recorded even for a producer that does not qualify for settlement. Repeated observations set the same flag once. At rollover the current flag moves into the completed window and older bits expire. Settlement descendants do not change saved history. A later committed anchor records those blocks when they become part of the accepted prefix. The completed window stays fixed throughout the epoch being evaluated.

Ordinary consensus states, rootless checkpoints and historical challenge checkpoints retain the history at their own block. Recovery copies the substitute checkpoint's history. Bootstrap requires authenticated observations or explicitly trusted production data at the initial chain point. During creation Gateway reads this from its configured history provider at the selected starting point. The operator trusts that initial snapshot. Missing history grants no qualification. Existing clients without the field need an authenticated migration or a trusted new bootstrap.

Settlement counts each qualifying producer once using `q_i = min(p_i, r_i + c)`. Here `p_i` is the pool's submitted current stake divided by submitted total active stake. The retained share `r_i` starts from the explicitly trusted bootstrap distribution. The additional allowance `c` is currently an experimental `50` basis points, or `0.5` percentage points. A pool with a reference share of `0.02%` that claims `20%` therefore contributes `0.52%` toward settlement. Decreases reduce credit immediately. Discounts are never normalized back to `100%`. Exact fractions are added before converting the combined credit to basis points.

At each adjacent epoch transition the client sets the next reference to the previous epoch's capped credits for all pools. It does not copy the submitted shares or grant another allowance on each update. Pools without a retained reference start at zero. The reference is stored with each checkpoint and retained consensus state so historical challenge verification uses the reference from that point in history. A missing reference requires an explicitly authenticated migration or a trusted new bootstrap. Recovery through an explicitly trusted substitute also installs that substitute's reference.

The cap limits how quickly one pool can increase its settlement credit. Credit can still grow over successive epochs or across multiple eligible identities. [Mithril](#mithril-certified-stake) authenticates the stake amounts. The Gateway uses the destination client's reference to look for enough descendants. Insufficient evidence leaves the update pending.

Native leader eligibility uses the producer's stake in the block's own epoch. A pool with zero stake at the anchor can regain stake in the next epoch and produce a valid descendant. It contributes neither a qualifying pool nor stake credit to the earlier anchor. An absent stake row counts as zero for qualification. A malformed record or missing storage page fails verification.

Client-specific Gateway queries use the destination's saved production history and credit reference. They apply bridge and anchor observations for evidence selection and request more descendants when necessary. Standalone proof-height discovery uses indexed block observations as an estimate. Those observations cannot initialize or replace the client's production history. The Go verifier always derives history from its own checkpoint and authenticated blocks.

### 24-Block Unique-Stake Diagnostics

A mainnet study over epochs `629` and `630` measured how much unique stake appears in a 24-descendant-block range.  The table below shows the active stake represented by unique descendant-producing pools before applying the pool-registration cutoff rule.

Mainnet:

| percentile   | unique stake bps | percent stake |
| ------------ | ---------------: | ------------: |
| p10          |          442 bps |         4.42% |
| median       |          511 bps |         5.11% |
| p90          |          580 bps |         5.80% |
| p95          |          600 bps |         6.00% |
| p99          |          633 bps |         6.33% |
| max observed |          716 bps |         7.16% |

A two-epoch Blockfrost preprod study over epochs `287` and `288` measured the same 24-descendant-block range.

Preprod:

| percentile   | unique stake bps | percent stake |
| ------------ | ---------------: | ------------: |
| p10          |         5594 bps |        55.94% |
| median       |         6343 bps |        63.43% |
| p90          |         6995 bps |        69.95% |
| p95          |         7130 bps |        71.30% |
| p99          |         7361 bps |        73.61% |
| max observed |         7641 bps |        76.41% |

This is a useful sanity check for parameter selection: in the observed mainnet sample, 24 descendant blocks generally represented roughly 511 bps of unique active stake, so the embedded stake threshold is set to that mainnet median. In the observed preprod sample, the same 24-block range usually exceeded 5000 bps because stake was much more concentrated across the producing pools.

It's clear from these diagnostics that Preprod has far fewer active/producing pools, and stake is much more concentrated among the pools that produce blocks. So a short 24-block window samples pools that represent a much larger fraction of total active stake. We can see that in preprod, in approximately 90% of cases, we would reach 5000 bps unique stake well before the 24-block window is over, whereas on mainnet we would be lucky to get **500** unique stake bps in a 24 block window. The observed median was 511 bps. This means if we configure our unique stake threshold to around 511 bps, then about 50% of the time we will reach heuristic settlement ("finality") in 24 blocks ( it will actually be less than 50% of the time as we then need to qualify the unique stake which will increase the timeline further).

Also note that this conversation takes place before our **qualified** unique stake application, i.e, we actually only sum unique stake from pools created prior to 2026.

The [mainnet stake distribution study from October 9, 2026](../studies/cardano_probabilistic_finality/mainnet-stake-2026-10-09/) examines 100 epoch transitions and replays recent-production qualifications against the current 24-descendant, five-pool and 511-basis-point policy. It measures how limits on stake changes could restrict fabricated allocations and how production qualifications affect settlement time. These restrictions do not authenticate stake amounts.

That study used the earlier fixed January 2026 registration cutoff. It does not measure the availability impact of the rolling six-month requirement.

### Header

Gateway returns logical observation evidence with the following fields. Hermes commits that evidence through `observation_chunk` operations. A full logical header cannot execute as a client update. The logical evidence carries:

- `trusted_height`
- `bridge_blocks`
- `anchor_block`
- `descendant_blocks`
- `host_state_tx_hash`
- `host_state_tx_output_index`
- `new_epoch_context` when the anchor rolls into `epoch N+1`
- `is_checkpoint` (proto field 12): rootless checkpoints advance trusted block
  tracking and renew client expiry without extracting a HostState root or
  creating an IBC consensus state. Checkpoint headers leave `host_state_tx_hash`
  empty and `host_state_tx_output_index` at zero.

Client expiry uses the latest committed checkpoint's authenticated block time. A forward update must arrive before that checkpoint's trusting period ends. An epoch table proposal alone does not renew expiry. Temporary descendants do not renew it either. Checkpoints leave existing proof roots, timestamps and delay metadata unchanged. A checkpoint height cannot be used for membership proofs, absence proofs or packet timeouts because it has no IBC consensus state. This behavior requires the updated Cosmos client code but no new protobuf fields.

The important thing to notice is that the header does **not** try to prove arbitrary Cardano ledger state. Just like the Mithril path, it is still centered around the Cardano `HostState` transaction/output that contains the `ibc_state_root`. The new part is that `trusted_height` is now real: `bridge_blocks` must connect the already-trusted consensus block hash at `trusted_height` to the new `anchor_block`, and only the post-anchor `descendant_blocks` are used for the probabilistic score.

The header no longer carries relayed score metrics or a relayed HostState transaction body. The verifier recomputes the probabilistic metrics locally for storage/telemetry, and it recovers the HostState transaction body directly from the authenticated anchor block witness before extracting `ibc_state_root`. On an adjacent epoch rollover update, the header also carries the authenticated epoch context for the new anchor epoch so the client can continue on the same client ID without operational redeployment.

A relayer needs every transaction body to show that it did not skip a packet or pool update. Most blocks need no witness signatures. Gateway reads complete blocks from Cardano and sends one versioned CBOR array in `block_cbor` for every bridge block and anchor. Settlement descendants carry only `header_cbor`.

Version `1` encodes `[1, header, transaction_bodies, witnesses, auxiliary_data_hash, invalid_indices]`. The client authenticates the header and checks the four component hashes against its body commitment. Every disclosed component keeps its original CBOR encoding. Each omitted component is represented by its 32-byte BLAKE2b digest.

Gateway always hashes auxiliary data. It includes the original witness sets only when a phase-two-valid transaction registers or retires a pool. The client checks this condition against the authenticated transaction bodies and invalid indices. It verifies the required operator and owner signatures and rejects unnecessary witness sets. A digest proves neither the availability nor the encoding of the omitted data.

Upgrade Gateway and the destination client together. The client rejects raw ledger blocks in `block_cbor` even when the opening is larger. Hermes commits to the exact bytes and stages up to four blocks per transaction subject to the gas limit.

### Snapshot storage

Freezing a client once required rewriting its entire pool history. With 4,000 pools that could exceed the host's transaction gas limit. The [shared store](../cosmos/cardano-probabilistic-light-client-core/state/verification_records.go) now keeps `ClientState` and `ConsensusState` small. New clients use `storage_version = 3`. The [host migration](#migration-from-storage-version-2-to-3) preserves existing checkpoints. The next epoch update writes the denser stake and credit pages.

Storage version `3` reduces the cost of epoch updates. In a local Injective benchmark with 5,376 pools, gas consumption fell by **81%** and the number of required transactions fell by **86%**.

The client stores its verification generation and a checkpoint reference. Each checkpoint records the slot, block hash and nonce accumulators. It references pool registrations, stake, settlement credit, production, certificate counters, settled history and packet state in the host's authenticated store. Module genesis export includes these objects so restart and state sync need no external snapshot service.

Immutable [pages](../cosmos/cardano-probabilistic-light-client-core/state/snapshot_map.go) hold up to 4 KiB each. Page hashes bind the encoding version, record kind and network configuration. An update copies changed pages and shares the rest with older checkpoints. A leaf holds up to 96 stake rows or 60 settlement credit rows. Each operation reuses authenticated pages from its starting checkpoint. Stake rows store a binary pool ID and a `uint64` amount. The sealed table retains its checked total. Production records carry their epoch so rollover can leave other pools' records untouched.

Checkpoints, receipts and unfinished sessions keep their referenced objects alive. Cleanup reclaims unreferenced data in batches. The settled block hash index still grows with committed history.

### Bounded verification

An observation can exceed the size or gas budget of one transaction. Gateway assembles it using the production and credit history Hermes queries at the chosen checkpoint. Hermes submits a series of `ObservationChunk` messages through `MsgUpdateClient`.

1. **Begin** pins the checkpoint and policy. A reverse hash chain commits to the ordered stake rows and block evidence. Each append supplies the remaining suffix commitment in `evidence_digest`. The client verifies the segment before saving progress.
2. **Stake and credit.** For a new table the client checks pool order, uniqueness, row count, total stake and the [Mithril-certified root](#mithril-certified-stake). Each upload contains exactly 1,792 rows or the final remainder. The client calculates settlement credit in batches of the same size over the previous table. Two full tables of 5,376 pools require three stake uploads and three credit steps.
3. **Blocks.** The client authenticates full blocks through the anchor and headers for later descendants. A block upload may supply a shorter authenticated prefix. Large collections of pool certificates continue in separate operations.
4. **Completion and activation.** Completion checks the observation digest and settlement thresholds and creates an immutable receipt. Only activation installs the anchor state. The client relies on Cardano consensus for ledger validity and does not execute every transaction or Plutus script. Temporary descendants cannot change the saved nonce, production or certificate counters. Uncommitted pages cannot provide packet proofs or serve as another update's base.

#### Session expiry and retries

Any signer can submit the next committed segment. Hermes resumes from the saved cursor and uses the original checkpoint when it rediscovers a pending epoch proposal. Exact retries leave the sequence unchanged. Repeating completion at a new sequence number or continuing finished work fails without consuming another step.

A [session](../cosmos/cardano-probabilistic-light-client-core/state/observation_session.go) expires 24 hours after creation in host block time. Retries cannot extend it. After a halt, the first committed block at or after `ExpiresAt` makes the session eligible for `ObservationDiscard` or permissionless cleanup and prevents further uploads. A live session cannot be discarded. The client itself expires at `LatestCheckpointTimestamp + TrustingPeriod` in host time. Only a committed forward checkpoint renews that deadline. Unfinished uploads, historical challenges and failed continuations cannot renew it.

#### Challenges and receipts

A challenger names the original receipt and verifies an alternative history from its saved checkpoint. The final challenge compares the settled anchors and authenticated ancestry of both receipts. Different temporary descendants or unsigned allocations alone cannot justify a freeze. Histories outside normal forward updates can also be verified in isolation.

A retained `receipt_id` allows paginated queries for that exact base checkpoint after normal checkpoint retention expires. The namespace and generation must match. After a restart the relayer checks the receipt anchor against settled ancestry, even if the old height index is gone. The alternative session keeps the original receipt available. Its completed receipt takes over that dependency until the evidence expires.

### Resource limits

| Operation | Limit |
|---|---|
| Public records | 4 KiB per client and 1 KiB per consensus state |
| Bootstrap | 64 MiB JSON input including base64 fields, 32 MiB each for the returned plan and cache file, 4,096 imports |
| Pools | 65,536 retained identities and 5,376 rows with nonzero election stake |
| Observation | 4,096 steps and 128 headers, including at most 96 bridge blocks and one anchor with bodies of up to 96 KiB each |
| Block upload | Up to four headers per step. Hermes sends one full body per transaction. |
| Stake uploads and settlement credit | 1,792 rows per batch with a shorter final batch when needed. |
| Verification queries | Up to 128 records per page. |
| Pool certificates | Up to 3,072 per body in batches of up to 128. |

[Verification and maintenance](../cosmos/cardano-probabilistic-light-client-core/state/observation_capacity.go) allow 26 million gas for their own work and reserve 10 million for transaction admission and SDK overhead. Exceeding the work budget leaves the staged changes unapplied. [Mithril bootstrap completion](#mithril-verification-gas) uses the host meter. The 26 million figure is a benchmark for that step. The 36 million simulation target requests 64.8 million gas with the public profile's `1.8` multiplier. Signed transactions target 900,000 bytes under the measured one-million-byte relayer setting.

A certified stake table above 5,376 rows prevents the client from advancing through that epoch. The largest certified table measured over mainnet epochs 533 to 670 contained [2,792 rows](https://aggregator.release-mainnet.api.mithril.network/aggregator/artifact/cardano-stake-distribution/epoch/533). In the [version 2 cold-start measurements](../tests/injective-probabilistic-lifecycle/evidence/stake-table-capacity.json), six disjoint sets of producers remained registered across six epochs. Only the latest set had stake. All four pool ID layouts fit at 5,504 active pools. Two exceeded 4,096 imports at 5,632. The supported limit keeps the original margin of 128 rows. Extra packet state or inactive registrations can exhaust the import budget sooner.

#### Shared-store gas measurements

At 4,000 pools the [version 2 SDK store comparison](../cosmos/cardano-probabilistic-light-client-core/state/shared_store_cost_test.go) measured 101,760 storage gas and 690 bytes for sharing. Copying the same pages with reference tracking cost 142 million gas and 2.75 MB. Releasing shared ownership cost 58,545 gas versus 109.32 million for the copy. These measurements used the rates at `49459c23` and exclude packet objects, checkpoints, recovery checks and transaction overhead. The [genesis memory test](../cosmos/cardano-probabilistic-light-client-core/state/snapshot_genesis_memory_test.go) also measures export and restore costs.

To reproduce the comparison, run this command in the core module.

```sh
RUN_STORE_COMPARISON=1 STORE_COMPARISON_OUTPUT=/tmp/shared-store-costs.json \
  CGO_ENABLED=1 CGO_CFLAGS="-O2 -D__BLST_PORTABLE__" GOWORK=off \
  go test ./state -run '^TestSharedStoreCostComparison$' -v -count=1
```

The [Injective execution report](../tests/injective-probabilistic-lifecycle/evidence/bounded-results.json) measured a 531-byte public client and peak execution near 2.48 million gas in the replayed cases. The test ran signed transactions against a native application with a controlled clock. The [readiness rehearsal](../tests/injective-probabilistic-lifecycle/READINESS.md) uses CometBFT and Hermes with synthetic Cardano history and Mithril signers. Neither establishes public-network inclusion, latency or worst-case gas usage.

### Latest Height

In probabilistic mode, `latestHeight` is no longer latest Mithril transaction snapshot height. Instead it means the latest Cardano block height at which the currently live `HostState` root is considered probabilistic-accepted under the configured heuristic.

The Gateway:

1. finds the current live HostState UTxO
2. finds the Cardano block that created that HostState transaction
3. loads descendant blocks after that height
4. loads epoch stake distribution for that block’s epoch
5. computes the probabilistic metrics
6. refuses to serve that height unless the thresholds are met

### New Client

Hermes creates a client at the requested Cardano height or the Gateway's current indexed point. The point must contain the deployment's HostState UTxO. The operator trusts the configured node and history providers for this initial checkpoint. Creation requires neither settled descendants nor replay of the bridge's earlier history.

Gateway collects the stake table, nonce accumulators, registrations, recent production, operational-certificate counters and packet state at that point. It includes zero-stake registrations, pending key changes, retirement timing and both mark and effective key bindings. Gateway queries its pool-history provider for missing historical certificates. Missing or inconsistent state stops creation.

1. Gateway passes the checkpoint and the aggregator URL from `MITHRIL_ENDPOINT` to its local `prepare-client` binary. The binary checks the [bootstrap certificate](#mithril-certified-stake) and produces the initial records and ordered import plan within the [resource limits](#resource-limits). Ordinary creation needs no operator-supplied bootstrap file.
2. Hermes submits `MsgCreateClient` with a commitment to that plan. It requests one import at a time through `QueryNewClient`. The host accepts only the next committed batch of eight pages or the final remainder. Another signer can resume the import but cannot reorder or split it.
3. The final import verifies the Mithril certificate against the imported stake table. Proofs remain unavailable while `bootstrap_pending` is true, even if the client reports `Active`.

Gateway defaults to a 48-hour trusting period and enforces that minimum. Keep `CONSENSUS_HISTORY_CACHE_DIR` across Gateway restarts. The [plan cache](../cardano/gateway/src/query/services/client-initialization.ts) holds up to 64 unexpired plans. Gateway evicts expired plans. If all 64 are still live, it rejects a new checkpoint to preserve unfinished imports. Hermes sends the next sequence number and its on-chain commitment to the Gateway. The commitment identifies the exact import even when two plans start at the same Cardano height. Hermes checks the returned bytes before signing.

#### Replacing an unfinished client

If initialization stops before connection setup, save the `client_id` from the Cosmos `create_client` event as `OLD_CLIENT`. If the client is still within its trusting period, first try to resume it with `hermes update client --host-chain "$COSMOS_CHAIN" --client "$OLD_CLIENT"`.

`MsgCreateClient` commits the client to one import plan. If the Gateway loses its only copy and the node has pruned the original ledger point, Hermes cannot finish that plan. Create a fresh client once the Gateway has a newer checkpoint with a certified stake distribution. You can do this before the old client expires.

```sh
hermes create client --host-chain "$COSMOS_CHAIN" --reference-chain "$CARDANO_CHAIN"
```

Save the returned ID as `NEW_CLIENT`. Check that `latest_height` has advanced past the old checkpoint and `bootstrap_pending` is `false`. A pending client can already report `Active`.

```sh
hermes query client state --chain "$COSMOS_CHAIN" --client "$NEW_CLIENT"
```

Use the new ID and the ID of the Tendermint client on Cardano for the connection.

```sh
hermes create connection --a-chain "$COSMOS_CHAIN" --a-client "$NEW_CLIENT" --b-client "$TENDERMINT_CLIENT"
```

Once the old checkpoint's trusting period ends, any signer can submit `/ibc.lightclients.probabilistic.v1.MsgContinueClient` on the Cosmos chain. Set `signer` to your address, `client_id` to `OLD_CLIENT` and `operation` to `9`. The first call releases the bootstrap references and removes the progress record. Repeat it to reclaim unused pages in bounded batches. Shared pages remain available to other clients. The abandoned client stays expired.

### Epoch transitions

An observation may cross one epoch boundary from its trusted checkpoint. Its new table must match a Mithril certificate already verified by the destination client. Temporary descendants advance working state only. The committed checkpoint retains the anchor nonce, registry, production and certificate counters.

The client derives a block's epoch from its signed slot and the stored current
epoch boundaries. Those boundaries provide the network's epoch length and slot
offset for the supported Babbage and Conway eras. At rollover the client computes
the next boundaries from that stored schedule. The protobuf still carries
`epoch`, `epoch_start_slot`, `epoch_end_slot_exclusive`, and
`slots_per_kes_period`, but their values must exactly match the client's schedule
and KES configuration. A relayer cannot change those values through an update.
The initial epoch boundaries remain part of the trusted bootstrap configuration.
An era that changes the epoch schedule needs an authenticated schedule transition
before this verifier can support it.

The client also derives each next epoch nonce from verified headers. Its
checkpoint stores the evolving nonce, candidate nonce, previous-block hash nonce
and saved epoch block nonce together with the current epoch nonce. At rollover it
combines the old candidate and saved epoch block nonce before verifying the first
header. It then advances the saved epoch block nonce. Every verified VRF output
updates the evolving nonce using Cardano's nonce hashing rules. The candidate
copies it only when the header slot plus the configured randomness window is
strictly before the next epoch start.

Bridge blocks and the anchor advance the stored nonce state. Settlement
descendants advance a temporary copy so the next update can process them again
from the anchor. Retained consensus states and challenge checkpoints keep their
own nonce state. The compatibility field `new_epoch_context.epoch_nonce` must
match the locally derived value. An incorrect nonce rejects an update. It does
not by itself count as misbehaviour or become accepted after the challenge delay.

Bootstrap requires an explicitly trusted starting checkpoint with all these
running values. The checkpoint provider must obtain the running values at that exact point. The epoch nonce alone is insufficient. Operators
must set `CARDANO_RANDOMNESS_STABILISATION_WINDOW_SLOTS` from the network's
protocol rules. The supported Praos rules use `3*k/f` for Babbage and `4*k/f` for
Conway. A transition that changes this rule requires an authenticated client
configuration change before synchronization can continue. Existing clients
without running nonce state need an explicit authenticated migration or a new
bootstrap. The current epoch nonce alone cannot fill in the missing values.

An installed stake allocation remains canonical for forward updates in its epoch.
A different unsigned allocation rejects a normal update. Only incompatible
verified settled histories can freeze the client. The first supplied stake distribution still uses the challenge
model described below.

The static local Caribic devnet explicitly sets
`CARDANO_STABILITY_ASSUME_STATIC_STAKE=1`. With that opt-in, Gateway normalizes
the Ogmios 6.12 live fractions across the positive-stake pool set because Ogmios
reports each pool relative to total ledger stake, including stake that is not
delegated to a pool. This gives the local Praos check active delegated stake,
but it is not an epoch-frozen leader-election snapshot. The flag is only safe
for a static local devnet and is removed when Caribic configures a public
network. Public deployments use the configured current-epoch and historical
stake snapshot sources and must not enable this fallback when delegations can
change.

## Epoch certification

Hermes checks `QueryEpochUsability` at a committed destination height and submits available [Mithril certificates](#mithril-certified-stake) before staging dependent updates. It waits for `usable`. Missing certificates leave the epoch `pending`. A stale or malformed response stops the update. Elapsed time and host activity cannot substitute for certification. Each retained proof root still needs certification for its own epoch.

## Mithril-Certified Stake

The epoch nonce comes from verified block history, and pool identities and VRF
keys come from the registration registry. Stake amounts are the remaining
part authenticated by Mithril. Every client starts from certified stake and every subsequent epoch table must match a verified certificate. The client waits when the certificate is unavailable.


The anchor is three client-state fields, trusted at bootstrap like the
checkpoint: `mithril_epoch`, `mithril_aggregate_verification_key` and
`mithril_protocol_parameters_hash`. They name the aggregate verification key
that signs Mithril certificates in that epoch and the hash of its protocol
parameters. Every client must be created with them.

A relayer submits `MithrilStakeCertificates` through `MsgUpdateClient`. It
carries Mithril aggregator certificates in JSON from consecutive epochs,
starting at `mithril_epoch`. For each certificate the client:

1. requires `current_epoch` to equal the anchor epoch and the certificate's
   aggregate verification key to equal the anchor's;
2. accepts the certificate's protocol parameters only if their hash equals the
   anchor's, because certificate metadata, including the quorum parameters, is
   not signed;
3. checks that `signed_message` is the hash of the protocol message, with parts
   in Mithril's enum order, and verifies the STM multi-signature over it;
4. requires the certificate to certify a Cardano stake distribution, so the
   anchor cannot pass an epoch without recording its stake;
5. records the certified Merkle root for the epoch that distribution elects, and
   moves the anchor to the next epoch's signed verification key and parameters.

The verifier tests use reference vectors from mithril-stm 0.12.0, the version
used by Mithril mainnet aggregator 0.9.22 (`3f6cb73`). The lottery index bound
follows the [upstream correction](https://github.com/IntersectMBO/mithril/pull/3692).

- **Lottery.** An index wins if `ev / 2^512 < 1 - (1 - phi_f)^(stake / total)`.
  `ev` is the BLAKE2b-512 hash of `map`, the commitment-prefixed message, the
  little-endian index and the signature, read as a little-endian integer. As in
  mithril-stm's default backend, the client compares `2^512 / (2^512 - ev)`
  with `exp(-w ln(1 - phi_f))` by an exact Taylor expansion with an early stop,
  and `phi_f` within `f64::EPSILON` of 1 always wins. The logarithm is
  correctly rounded with exact arithmetic, so every processor reaches the same
  result.
- **Indices.** Every claimed index must win and be less than `m`. Indices must be
  unique, and at least `k` are needed.
- **`phi_f`.** Mithril authenticates `phi_f` only through its U8F24 encoding in
  the parameters hash, while the lottery uses the exact float. The client
  requires the canonical value of the encoding: the binary64 nearest the
  decimal with the fewest digits that encodes to it. A configured `phi_f` with
  at most seven digits after the point always qualifies, and the lottery input
  is then a function of authenticated data.
- **Decoding.** Aggregate keys and signatures are decoded strictly:
  - integers go into typed fields;
  - byte strings must be JSON arrays of their exact length;
  - unknown fields, duplicate keys and trailing data are rejected;
  - signatures must be G1 subgroup points other than infinity.

`tests/mithril-reference` regenerates reference vectors from the pinned
mithril-stm and fixed crates. The tests check:
- every lottery outcome of upstream-signed certificates, including stakes above
  `2^63`;
- upstream aggregates, and their rejection once an index that did not win is
  claimed;
- U8F24 conversions at and around half points.

Fuzz targets cover certificate and multi-signature decoding and verification.

Mithril certifies the distribution of epoch `N`, the snapshot taken at its end,
during epoch `N+1`. That distribution elects the slot leaders of epoch `N+2`.
On mainnet the certificate appears minutes into epoch `N+1`, about five days
before it is needed, so relayers record it well before the rollover. Mithril's
distribution holds every pool with nonzero stake in that snapshot, which is the
table the client accepts.

An observation session uploads a new epoch's stake rows in Mithril's pool ID
order, the order of the canonical bech32 identifiers. As it seals the table,
the client builds Mithril's Merkle root from the pool IDs and lovelace stakes,
keeping only the mountain range's peaks. The receipt and the activated epoch
table record that root. A table that differs from a root Mithril has already
certified for its epoch does not seal, so no receipt can rely on it. When a
session uses a new epoch table, its root must already match a verified certificate. Missing certification rejects sealing and activation.

Older binaries could accept uncertified tables. Their retained accepted roots now block proof use until matching certificates are verified. A contradicting certificate freezes the client. A matching certificate removes its accepted-root record. Recovery cannot carry uncertified history into a replacement generation.

Mithril's authority also bounds misbehaviour evidence. A receipt whose table
differs from a root Mithril has certified for its epoch cannot serve as
evidence, whenever the certificate arrived, so an alternative history built on
a disproved table cannot freeze a client whose installed table Mithril
certified. If instead the client's own installed table is the disproved one,
the certificate itself freezes the client.

A client never starts from a stake table that only the response window
protects. A client bootstrapped in epoch `C` is created with the anchor for
epoch `C-1`. The final step of its bootstrap carries the certificate signed in
`C-1` that certifies epoch `C-2`'s distribution, which elects epoch `C`'s
leaders. Before the bootstrap completes, the client verifies that certificate
against the anchor, computes Mithril's Merkle root over the imported stake
table and requires the two roots to be equal. Bootstrap completion records the
root and advances the anchor to epoch `C`. With zero IBC time and block delays,
a proof can use that epoch later in the same host block. The client accepts
`MithrilStakeCertificates` once bootstrap completes. With the largest supported
table, 5,376 pools, the core bootstrap test measured about 6.1 million gas for the final step. A
genesis builder using `InitializeFromTrustedCheckpoint` must supply
the same certificate.

The bootstrap tool therefore requires an aggregator, for example
`go run ./cmd/bootstrap -input trusted-checkpoint.json -output bootstrap.json
-mithril-aggregator https://aggregator.release-mainnet.api.mithril.network/aggregator`.
The certificate that sealed epoch `C-3`'s distribution, signed in `C-2`, names
the key and parameters that sign epoch `C-1`'s certificates, and gives the
anchor. The tool fetches the certificate that sealed epoch `C-2`'s distribution
and checks it against the trusted table before writing the bundle, so a
bootstrap needs an epoch of at least 3. The public aggregators are
`release-mainnet`, `release-preprod` and `pre-release-preview` at
`https://aggregator.<name>.api.mithril.network/aggregator`.

Caribic's local network runs its own aggregator and two signers, one for each
of two of its five producers. The aggregator certifies Cardano stake
distributions with `k = 5`, `m = 100` and `phi_f = 0.65`. As in Mithril's own
tests, the aggregator and signers start in epoch 1, since in epoch 0 there is
no earlier epoch to read signers from. The aggregator creates the genesis
certificate in epoch 2 from the signers registered in epoch 1, and they sign
from epoch 3. A client
bootstrapped in epoch C needs the certified distributions of epochs C-3 and
C-2, so a new local network's first client waits for epoch 5. With 5,000-slot
epochs that would be about seven hours. Instead, `caribic start network`
steps a new network's clock forward 300 seconds at a time, as the migration
rehearsal does, and every producer must reach each step on the indexed
history. Mithril follows epochs on the chain, so it isn't affected. Each
epoch is left only once the nonce service has observed it and Mithril has
done its work there: signer registrations, the genesis certificate, and the
previous epoch's stake certificate. Startup returns in epoch 5, once Mithril
has certified the distributions of epochs 2 and 3. From then on the clock
runs at normal speed and the network keeps its usual parameters. Public
networks run no Mithril containers.

This startup acceleration prepares Mithril but does not satisfy the six-month
pool-age rule. A transfer rehearsal that keeps the production rules uses the
[pool-aging rehearsal](../scripts/ci/aiken-contract-migration/advance-migration-clock.py) to
advance real canonical pool history before creating clients. A
[cold checkpoint](channel-upgrades.md) can reuse that mature history in a
separate local network. Deploy fresh contracts when restoring a network-only
checkpoint for a changed blueprint.

The Gateway's `MithrilStakeCertificates` query returns up to four certificates
that extend a given `mithril_epoch`, ready to submit as a client message.
Hermes asks for them from each client's refresh task and before it
stages a new epoch table, and submits any it receives. After an empty answer it
waits ten minutes before asking again for the same epoch. The Gateway also
refuses to propose a stake table that differs from a distribution Mithril has
certified for its epoch, because the client would reject or freeze on it.

See [substitute-client recovery](#substitute-client-recovery) for the certification checks when replacing a checkpoint.

We recommend that validators on each host chain agree on a single BLS backend even though `blst` and `gnark-crypto` produced identical app hashes and gas charges for every block in our [Injective benchmarks](https://github.com/cardano-foundation/cardano-ibc-incubator/actions/runs/50332040771). Both `CGO_ENABLED=0` and `CGO_ENABLED=1` use `gnark-crypto` by default. To select `blst`, build with `CGO_ENABLED=1` and `-tags=mithril_blst`. Requesting `mithril_blst` with cgo disabled fails at compile time. BLS point decoding speed can vary between the two libraries, but both use the same gas schedule.

Choose the build that fits your chain’s existing dependencies. For example, a chain that already uses `gnark-crypto` and builds without cgo can keep `CGO_ENABLED=0` and use the default verifier without adding a C toolchain or `blst`.

For distributed amd64 binaries built with `blst`, set `CGO_CFLAGS="-O2 -D__BLST_PORTABLE__"` and `GOAMD64=v1` in the host build. Avoid CPU-specific compiler flags such as `-march=native`. The host build controls the C compiler flags for `blst`.

This adds Mithril's assumptions: the genesis key behind the anchor and an
honest majority of the stake that signs Mithril certificates. A client cannot
be created until Mithril certifies the distribution that elects its bootstrap
epoch's leaders. If Mithril later never certifies some epoch's distribution,
the anchor cannot advance past that epoch. Dependent updates and proofs remain blocked until the missing certificate becomes available.

### Mithril verification gas

Certificate updates and bootstrap completion charge the host transaction gas meter. Relayers choose a gas limit within the host's per-transaction maximum. Simulate the whole bootstrap transaction, including the stake-root calculation and state writes. Its 26 million gas figure is a benchmark target.

With the SDK’s infinite simulation meter, the client checks gas through the final state writes against the host’s positive block gas limit. If block gas is unlimited, the fallback is 36 million. To simulate larger updates on that host, supply a finite simulation meter with enough gas.

The Gateway defaults to 50 million gas per certificate verification pass during offline preparation. Set `CARDANO_MITHRIL_PREPARATION_GAS_LIMIT` to override it. The standalone `cmd/bootstrap` defaults to 36 million and accepts `-mithril-gas-limit`. An on-chain stake update can carry up to eight certificates totaling at most 880,000 bytes. One certificate can use that entire budget. During bootstrap the certificate and the other fields of the completion message must fit together in 880,000 bytes.

## Host-Chain Software Upgrades

A Cardano hard fork can break the light client's ability to decode new blocks and require partner chains to deploy a new binary containing an updated verifier.

A Cosmos partner needs a new binary when its Go light client or a linked dependency requires one of these changes.

- Support a new Cardano header, body, transaction or witness encoding, signature scheme or commitment rule.
- Match Cardano's rules for leader eligibility, epoch nonces, pool certificates or transaction effects.
- Verify Mithril certificates, [signer weights](https://github.com/cardano-foundation/cardano-ibc-incubator/pull/1277) or stake distributions correctly.
- Follow changes to `HostState`, packet lanes or IBC membership and non-membership proofs.
- Raise a built-in size, gas or storage limit when required evidence cannot fit even with batching.
- Fix unsafe, inconsistent or stalled verification, or change trust, settlement, misbehaviour, expiry or recovery rules.
- Adapt to incompatible Cosmos SDK, ibc-go, message or storage changes.

Even **without a hard fork**, a `cardano-node` release can start using a valid encoding the client cannot read, expose a disagreement with a corrected ledger rule or produce a block above a fixed limit. The [advertised version change from `11.1` to `11.3`](../tests/cardano-hard-fork/README.md) needed no upgrade. If only delivery fails, fix the provider, Gateway or relayer.

For compatible upgrades, test the [upgrade invariants](INVARIANTS.md#compatible-host-upgrades-and-cardano-hard-forks) with both binaries and packets in flight. Preserve the `08-cardano-probabilistic-N` store, type URLs, keys, historical states and authenticated snapshots. Define the activation height and apply any required migration.

A compatible upgrade keeps client, connection and channel IDs, Aiken scripts and voucher denominations. Creating a new client leaves existing connections bound to the old ID. The Go client rejects `MsgUpgradeClient` because it has no authenticated commitment authorizing state replacement.

### Migration from storage version 2 to 3

The [SDK migration](../cosmos/cardano-probabilistic-light-client-core/state/migration.go) upgrades version `2` clients in place. Keep the client IDs, connections, channels and both stores. Packet commitments, proof heights and trust deadlines stay unchanged. Expired and frozen clients still need [recovery](#substitute-client-recovery).

Before scheduling the upgrade, check that the SDK module version and the client storage version are both `2`. For Injective, use the node’s REST URL and the client ID from each connection.

```sh
curl -fsS "$INJECTIVE_REST/cosmos/upgrade/v1beta1/module_versions?module_name=08-cardano-probabilistic" |
  jq -er '.module_versions[] | select(.name == "08-cardano-probabilistic") | .version'
curl -fsS "$INJECTIVE_REST/ibc/core/client/v1/client_states/$CLIENT_ID" |
  jq -er '.client_state.storage_version'
```

Rehearse on a copy of the host database at one height. Record the client status, latest height, checkpoint reference and outstanding packets. Measure upgrade time and memory with the full retained history. The migration checks the stored checkpoints and their pages before committing either store. Resolve any missing or inconsistent records before proceeding.

Wire `WithGenesisStores` as shown for [v8](../cosmos/cardano-probabilistic-light-client-v8/README.md#integration) or [v10](../cosmos/cardano-probabilistic-light-client-v10/README.md#integration). Keep the existing mounts. Only a first installation needs `StoreUpgrades.Added`. The app module registers the migration and declares `ConsensusVersion() = 3`. Have the scheduled SDK upgrade handler call `ModuleManager.RunMigrations` with the persisted version map and return its result. Setting the version to `3` by hand skips the migration.

Pause relaying for the upgrade and deploy the matching Gateway and Hermes. Repeat both queries after restart and confirm version `3`. Compare the recorded state and resume relaying on the same route. Restart unfinished observation uploads. An unfinished substitute recovery requires fresh governance approval.

If a client is still initializing, keep the original Gateway volume mounted at the same `CONSENSUS_HISTORY_CACHE_DIR` path. The upgraded Gateway can read a version `2` plan from `client-initialization/` to resume that client. New clients use `client-initialization/v3/`. If the original plan is lost and the Gateway cannot reproduce the committed imports, [replace the unfinished client](#replacing-an-unfinished-client).

The migration leaves pre-snapshot clients with version `0` unsupported and unchanged. Use a fresh test database if you ran the earlier experimental version `3` build at `6df655416ffe`. That build used a different checkpoint hash context and cannot run the version `2` migration.

## Substitute-Client Recovery

A Cosmos chain can recover an expired or frozen `08-cardano-probabilistic` client (the **subject**) from an active client (the **substitute**). Recovery updates the subject in place. Existing connections, channels, packets, escrow and voucher denominations stay on the original route. See the [operator runbook](probabilistic-client-recovery.md#injective-operator-runbook) for preflight, submission and verification.

### Recovery compatibility

Both clients must have completed bootstrap and use the same concrete protobuf type and storage version. The [client fields](../cosmos/cardano-probabilistic-light-client-core/state/proposal_handle.go) and [checkpoint verification context](../cosmos/cardano-probabilistic-light-client-core/state/verification_bootstrap.go) must agree.

| Area | Required match |
|---|---|
| Deployment | Cardano chain ID, upgrade path, HostState NFT policy ID and token name, packet lane policy ID |
| Time | System start, slot length, maximum clock drift and epoch boundaries for the substitute's current epoch |
| Consensus | Slots per KES period, maximum KES evolutions, both parts of the active-slot coefficient and the randomness stabilisation window in slots |
| Trust | Both clients must agree on the use of a Mithril anchor. Recovery requires certified substitute state. |

The substitute must advance the proof height and have a strictly newer Cardano checkpoint by height, slot and timestamp. Its latest consensus state must match its authenticated proof checkpoint. Both the checkpoint epoch and the proof epoch must be usable. The subject inherits the substitute's trusting period. Operators must review that value separately because the two periods can differ.

The [Mithril anchor](../cosmos/cardano-probabilistic-light-client-core/state/mithril_stake.go) must be in the checkpoint epoch or one of the next eight epochs. Every epoch from checkpoint through anchor needs a certified root. Within that range the substitute must agree with any root already certified by the subject. Anchors at the same epoch must match. An earlier proof checkpoint also needs its own certified root. Activation checks that both pinned stake tables match their certificates.

### Approval and activation

1. The host's IBC authority submits `MsgRecoverClient`. The client pins the substitute's current checkpoint, proof checkpoint, consensus state, Mithril anchor and certified roots. If the operational-certificate counter snapshots match, activation can finish immediately.
2. Otherwise the subject remains frozen and emits `probabilistic_recovery_pending`. Any funded signer can continue the [counter scan](../cosmos/cardano-probabilistic-light-client-core/state/verification_recovery.go) with `MsgContinueClient` operation `12`. Each call checks up to 32 retained subject counters. Every counter must still exist and its value must be at least as high. A scan of `N` counters needs at most `max(1, ceil(N / 32))` successful calls.
3. Activation rechecks the substitute's current record and the pinned checkpoint's remaining lifetime. Normal progress in the same generation leaves the pin unchanged. A freeze, generation change, expired pin or counter rollback prevents activation. Only a fresh authorization can replace an unfinished preparation and restart the scan.

Activation installs the pinned state under the subject's original storage namespace and a new verification generation. The subject inherits the substitute's consensus height, checkpoint, epoch contexts, production history, stake credit and certificate counters. Subsequent counter checks start from that pinned snapshot. The old generation's proof roots, receipts and sessions immediately become unusable. Cleanup releases unused objects separately.

IBC proof delays start at the host time and height of activation. When both delays are zero a proof can use the recovered consensus state later in the same block. A relayer can resume certificate submission beyond the adopted anchor.

## HostState Root Authentication

Just like the Mithril path, this client is **not** verifying arbitrary Cardano state directly. It is verifying a Cardano IBC-specific commitment architecture centered around the HostState UTxO.

The client:

1. authenticates the relayed anchor block witness
2. finds the transaction inside that block whose body hash equals `host_state_tx_hash`
3. loads the output at `host_state_tx_output_index`
4. verifies that output contains the expected HostState NFT
5. requires an inline datum on that output
6. decodes the datum and extracts `ibc_state_root`

That extracted root becomes the authenticated root in `ConsensusState`, and later ICS-23 proofs are checked against it.

The HostState datum decoding and ICS-23 proof verification were carried over from the Mithril client. The proof model is the same; only the trust anchor that authenticates the root changed.

## Finality Parameters

The current finality parameters are embedded in the light-client module:

- `threshold_depth = 24`
- `threshold_unique_pools = 5`
- `threshold_unique_stake_bps = 511`
- `depth_weight_bps = 2000`
- `pools_weight_bps = 2000`
- `stake_weight_bps = 6000`

They are not supplied by the Gateway and are not serialized into `ClientState`.


### Permissionless HostState heartbeats

Rootless checkpoints keep an idle Cardano client on the counterparty active without a Cardano heartbeat transaction. Hermes continues scheduling those checkpoints from the client's remaining lifetime and bounded maintenance budget. A heartbeat schedule does not replace client refreshes. In particular, the supported 48-hour trusting period is shorter than a five-day Cardano epoch.

The default Caribic profile does not schedule automatic HostState heartbeats. An ordinary observation can publish a fresh proof-bearing consensus state without a HostState transaction at the anchor. It authenticates complete intervening block bodies and advances the tracked HostState and packet-lane snapshot. This establishes the current state rather than assuming that an old root stayed unchanged. Rootless maintenance checkpoints still do not publish packet-proof consensus states.

Any funded payment-key signer can submit a root-preserving HostState heartbeat without the deployment authority. The HostState validator permits at most one heartbeat per epoch, starting at its midpoint. A relayer that misses the midpoint can retry later in the same epoch. The finite validity interval must stay inside that epoch and may be at most two minutes. The output's protected `last_heartbeat_time` must equal its upper bound. Ordinary operations preserve this clock. Heartbeats remain disabled during shutdown and by the existing heartbeat restriction bit. The IBC root, sequences, authority and HostState value remain protected.

The epoch origin and duration are immutable validator parameters. Deployment reads them from the node's era summaries and includes the same timing in its plan as `heartbeatSchedule` and its bridge manifest as `heartbeat_schedule`. Gateway checks this timing against indexed block slots and Ogmios before constructing a heartbeat. It uses the same midpoint and epoch limit as Aiken. Indexed evidence of an ordinary HostState transaction in the current epoch suppresses an unnecessary heartbeat. The caller-written monitoring timestamp cannot suppress one. An operator can still enable the optional Hermes worker with `host_state_heartbeat_interval`. It follows Gateway's returned check delay and uses the configured interval for retries. Remove the setting from existing configurations and restart Hermes to disable the worker.

This schedule requires the matching deployed HostState scripts and timing metadata. Older scripts keep their existing behavior. Gateway rejects missing timing metadata instead of guessing the deployed contract's schedule. An existing upgradeable deployment needs an approved successor with the new HostState parameters. Public commitment schemas, datum fields and redeemer constructors are unchanged.

Disabling automatic submission removes recurring heartbeat transactions from the default schedule. Counterparty checkpoint gas, Cardano-side client updates, infrastructure and setup remain separate costs. Manual or explicitly enabled heartbeats still incur their transaction fees.

The protected permissionless heartbeat clock was introduced in wire version 5. Historical five-field control datums remain readable by Gateway. Counterparty light clients treat the control field opaquely, so their HostState root decoding does not change.

For application status, `LatestHeight` accepts `x-cardano-include-timestamp: true`. Its response metadata contains `x-cardano-block-timestamp-ns`, the ledger timestamp of the exact accepted block returned in `height`. The Gateway rechecks the canonical anchor and final stability descendant before returning both. Relayers must reject missing or invalid timestamps rather than use their local clock. This avoids constructing a second stability header solely to obtain the timestamp.
State-only Gateway queries may set `x-cardano-include-proof: false` on `ClientState`, `ConsensusState` and `Connection`. These reads retain accepted-height selection and canonical-anchor rechecks but return an empty proof. Consensus states stored only in the private history still require authentication against the selected public tree. Omitting the metadata preserves proof generation.

Consensus-state lookups compare the full revision height. State-only responses normalize the matched datum entry using its bigint height so protobuf integer wrappers never change lookup semantics or lose precision.

When rolling out these query optimizations, deploy Gateway timestamp support before the updated Hermes binary. Hermes rejects an absent accepted-block timestamp instead of falling back to a local clock or a second header query.
