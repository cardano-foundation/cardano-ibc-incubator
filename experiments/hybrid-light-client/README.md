# Hybrid Cardano client for `08-wasm`

Changing how the native client reads a block requires a partner binary upgrade. In this experiment [the contract](contract/src) owns the Cardano state machine and IBC decisions. The [Go host](simapp/wasmhost/query.go) checks Ed25519, KES, VRF and Mithril STM cryptography. It has no pool registry, stake table or settlement policy. Rust derives the leader threshold from the authenticated stake and checks the verified VRF output against it.

The [migration test](simapp/client_test.go) stages block 4 from the [devnet capture](../../tests/cardano-hard-fork/evidence/node-upgrade.json). The first contract rejects a compact opening for block 5. After an authorized `MsgMigrateContract` the same client can extend that candidate using the opening. A [second test](simapp/chain_test.go) migrates a client with a settled packet commitment and verifies the proof again. The Go binary stays running. This exercises a change to the block witness within Conway. A new cryptographic primitive would still need host support.

## What the client verifies

All versions require a Mithril certificate at creation. For a checkpoint in epoch `C` the operator supplies a trusted signing key and parameter hash for `C-1`. The contract verifies the certificate from `C-1` and matches the entire pool stake table against the signed root for distribution `C-2`. Only then does it publish the checkpoint and accept the signing key for `C`. A caller-supplied root alone cannot initialize a client.

The operator must independently authenticate the initial signing key and parameters, network schedule, chain point, nonces, pool registrations and VRF keys, production history, operational certificate counters and live bridge outputs. The stake certificate does not authenticate those fields.

A `certificate` authenticates the next signing anchor and stake root. A `stake` message supplies the complete table in pool ID order. The contract reconstructs the Mithril root before using any of those weights. A block that crosses an epoch needs the new table even when the block is only a settlement descendant. Neither message advances the IBC height.

An `observe` message supplies full blocks or compact openings through a proposed checkpoint followed by signed descendant headers. Each block must follow the previous hash, height and slot. The client derives the epoch nonce, checks the producer and follows pool certificates, HostState and packet lanes through the authenticated transactions. The alternative `stage`, `extend` and `settle` sequence splits the bodies across calls. The candidate hash binds each continuation. There is one replaceable candidate per client.

Publishing requires at least 24 descendants, five qualified producers and 511 basis points of capped stake. The [qualification rules](../../docs/probabilistic-light-client.md) include the six-month registration cutoff and production in the previous five completed epochs. Descendants update a temporary copy. Only the checkpoint becomes available to `timestamp_at_height`, `verify_membership` and `verify_non_membership`.

[Proof verification](contract/src/proofs.rs) checks the path, height, delay and sparse Merkle root. Transfer packets use the authenticated lane for that sequence. [Handshake tests](simapp/handshake_test.go) compare committed Plutus Data against ibc-go's protobuf connection, channel and Tendermint states.

When an `observe` stays in one epoch and every block uses a compact opening without witnesses, the contract reads only the [binding pages](contract/src/registry.rs) for the block and header issuers. Each page holds up to 64 pools. The contract still sums every stake amount and carries every row into the next snapshot. The [replay test](simapp/registry_test.go) compares the entire client store against full blocks after each update.

Raw blocks, disclosed witnesses and epoch crossings use the complete registry. At rollover a pool with at most 0.5% of stake always receives its full share because the credit cap increases by 0.5 percentage points. The contract skips the cap calculation for those pools and reduces stake fractions before doing arbitrary-precision arithmetic.

A `challenge` or `challenge_staged` must establish a conflicting settled history from a retained checkpoint. A `challenge_certificate` must show conflicting signed messages under the same Mithril anchor. Either freezes the client. The signing context for each table stays available for challenges until its last checkpoint is pruned. This includes the bootstrap table. Recovery through `MigrateClientStore` requires a frozen or expired subject and a newer active substitute with compatible rules, checksum and counters. It invalidates old proofs and restarts proof delays. A `prune` message releases an expired or discarded checkpoint and any registry or epoch data it was the last to reference.

## Correctness checks

The [mainnet bootstrap test](simapp/bootstrap_test.go) pins the epoch 660 certificate as the source of its trusted test key. It checks all 2,671 entries of distribution 659, rejects a change of one lovelace and uses the authenticated successor to verify certificate 661. The remaining checkpoint fields are local fixtures.

The [five-pool replay](simapp/caribic_test.go) follows one [Caribic capture](simapp/testdata/README.md) from epoch 46 through 49. In each format one client processes 306 consecutive blocks and settles 78 checkpoints without resetting. The test compares the nonces, pool identities, production history, stake and certificate counters with `cardano-node` through a redelegation and two key rotations. At each rollover it also checks that a missing certificate or stale stake table cannot advance the client.

The [ICS-20 migration test](simapp/inflight_test.go) sends 1,000 `stake` and 100 `stake` on the same channel. The first contract verifies the next Mithril certificate. A signed `MsgMigrateContract` upgrades the client while both packets are pending. The second contract installs the stake table and verifies the Cardano receive across the epoch boundary. The first transfer succeeds and the second times out. The test checks both balances and retries both completions.

The [single-producer replay](simapp/reference_node_test.go) checks 90 successive devnet blocks in both raw and compact form against a [`cardano-node` 9.1.0 capture](../../cosmos/cardano-probabilistic-light-client-core/testdata/praos_nonce_node.json.gz). It checks every height, slot and hash plus all five nonce fields and the operational certificate counter at the 81 sampled updates. The capture spans three epoch boundaries but has only one producer. The test uses locally signed stake tables and starts a new window from a recorded checkpoint in each epoch. It checks that the single producer cannot settle the chain.

The [settlement tests](simapp/settlement_test.go) use 10,000 units of stake so each unit is one basis point. They vary depth, producer count, stake, the 50 basis point growth allowance, registration age and production history around the cutoffs. The [rejection tests](simapp/rejection_test.go) compare the stored client data before and after invalid updates. A valid retry must still extend and settle the original candidate.

## Historical certificate replay

The [mainnet aggregator](https://aggregator.release-mainnet.api.mithril.network/aggregator/artifact/cardano-stake-distributions) served distributions 533 through 676 on 30 December 2026. Direct requests for 0 through 532 returned HTTP 404. This describes the available archive. It cannot establish whether an unavailable certificate was ever produced.

The [replay](simapp/history_test.go) submitted all [144 certificates](results/certificates.csv) to native Go and the contract. Both rejected certificates 534 through 538 because the older format lacks the signed current epoch and next protocol parameters. The test pins certificate 539 as its initial signing context. From 539 through 677 both clients verified all 139 certificates and their complete stake tables. Each Wasm bootstrap uses a fresh client with the preceding verified signing anchor. The other checkpoint fields are synthetic.

Certificate 582 had the largest signature at 62,110 bytes. Snappy reduced it to 40,436 bytes and the host received a 54,465 byte query. None needed the fallback. Above 47,250 compressed bytes the test encoder tries raw DEFLATE. Go charges for the full 96 KiB expansion bound before decoding it. A valid signature padded with JSON whitespace to that bound verified with DEFLATE. The same data exceeded the Snappy limit. The host must support both encodings. A future signature exceeding both compressed limits or the expansion bound could still halt verification.

Run `python3 replay-history.py "$(mktemp -d)"` with curl and the build tools below. CI runs the offline fallback and malformed input tests. The historical replay downloads the pinned corpus separately.

## Reproduce

Use Go 1.26.11 or later with CGO, a C compiler and rustup. Run from this directory.

```sh
rustup toolchain install 1.85.0 --profile minimal --target wasm32-unknown-unknown
./run.sh
./run.sh --benchmark
```

[CI](../../.github/workflows/hybrid-light-client.yml) runs the Rust threshold tests and all three contracts through Cosmos SDK 0.53.3, ibc-go and `08-wasm` v10.2.0 and wasmvm v2.2.3. The optional benchmark rewrites the [signed transaction results](results/transactions.json) and [individual verification measurements](results/baseline.json). No node is needed.

## Signed transactions against native Go

These v10 measurements [predate the IBC v8 metadata export](https://github.com/cardano-foundation/cardano-ibc-incubator/tree/8713ec2f84126ac46b41cea6ff47a4180ab47594/experiments/hybrid-light-client). The [Injective rehearsal](#injective-rehearsal) uses the updated contract.

The [comparison](simapp/comparison_test.go) runs the repository's [native v10 adapter](../../cosmos/cardano-probabilistic-light-client-v10) and the hybrid client on separate copies of ibc-go's local app. Both start from the same checkpoint and verify the same bootstrap certificate. Both must publish the expected height, hash, timestamp, epoch and host root. They must accept the same packet proofs and reject a wrong value and a wrong path. An ICS-20 receive must credit the recipient and a timeout must refund an escrowed transfer.

Each pair lists **native Go / hybrid**. Block updates include every transaction through publication of a usable proof height. The block and packet rows use 5,376 pools. The mainnet certificates are independent updates. Go receives the original certificate JSON. The hybrid client receives the signed fields and a compressed signature.

| Workload | Txs | Gas (millions) | Fee (`stake`) | Fee change | Execution (ms) |
|---|---:|---:|---:|---:|---:|
| One empty block | 5 / 1 | 11.257 / 7.574 | 337,713 / 227,221 | -32.7% | 23.2 / 27.2 |
| One mainnet body | 5 / 1 | 12.430 / 7.722 | 372,913 / 231,653 | -37.9% | 22.2 / 31.3 |
| Four bodies | 5 / 1 | 15.573 / 8.452 | 467,211 / 253,574 | -45.7% | 27.2 / 34.3 |
| One large body | 5 / 1 | 15.002 / 8.052 | 450,069 / 241,567 | -46.3% | 33.3 / 40.1 |
| Epoch transition | 91 / 3 | 193.690 / 21.762 | 5,810,896 / 652,854 | -88.8% | 541.7 / 422.0 |
| ICS-20 receive | 1 / 1 | 0.186 / 0.205 | 5,582 / 6,142 | +10.0% | 1.2 / 1.9 |
| ICS-20 timeout | 1 / 1 | 0.132 / 0.155 | 3,967 / 4,667 | +17.6% | 1.1 / 1.7 |
| Mithril 661 | 1 / 1 | 12.870 / 12.079 | 386,107 / 362,384 | -6.1% | 75.2 / 88.1 |
| Mithril 671 | 1 / 1 | 13.507 / 12.583 | 405,226 / 377,486 | -6.8% | 86.0 / 94.5 |

The receive includes a membership proof that cost 15,647 / 27,879 gas on its own. The timeout includes a non-membership proof that cost 15,647 / 26,151 gas on its own.

The hybrid one-block median was 23.9 ms at 12 pools, 28.2 ms at 2,500 and 31.3 ms at 5,376. [Before indexing](https://github.com/cardano-foundation/cardano-ibc-incubator/blob/e05f501c54a3920ff21e0bfafe4456aba056df8c/experiments/hybrid-light-client/results/transactions.json) the 5,376-pool case took 157.4 ms and used 10.214 million gas. The new run spent 4.05 ms per million gas for that update against 1.78 ms in Go. For an epoch transition the figures were 19.39 and 2.80 ms. Lower fees alone do not establish that validators can process a full block within the partner chain's time budget.

Both clients check the same compact bodies and 24 signed descendants per update. The [fixture](simapp/comparison_fixture_test.go) uses 12 signing pools, a `1/20` active slot coefficient and synthetic headers. The one-block case reuses the body of mainnet block 7,981,223. The four-block case uses [Pallas](../../scripts/benchmarks/cardano-block-openings/README.md) bodies `babbage4` through `babbage7`. The large case uses `babbage9`. These bodies exercise decoding and state tracking on the synthetic chain. They do not form a continuous mainnet history.

The epoch row includes a small test Mithril certificate, the new stake table and the first block with a bridge transaction. Native Go uploads 42 pages of 128 rows and advances settlement credit in 42 steps. It then activates the epoch and publishes the checkpoint. Block appends use [Hermes' packing limits](https://github.com/cardano-foundation/hermes-relayer/blob/1bc28bd58228db771f0c507570bc8694d642288d/crates/relayer/src/chain/cardano/staging.rs#L489-L556) of four blocks per message and four append messages per transaction. The hybrid client submits the certificate, table and observation in three transactions. Bootstrap and channel setup are excluded.

The [app](simapp/comparison_app_test.go) requests 120% of simulated gas. At `0.025stake` per unit of requested gas it rounds each fee up to a whole coin. It checks the signer's balance after each commit. These are local test coins. Partner fees depend on the chain's gas schedule, host query charges and relayer settings.

[All results](results/transactions.json) include the 12 and 2,500 pool cases, signed bytes, peak gas used and requested per transaction, `CheckTx` time and isolated proof costs. Times are medians of 11 trials after one warmup on an Apple M5 with `GOMAXPROCS=1`. Each trial starts fresh apps. The harness alternates which client runs first. Execution sums `FinalizeBlock` time for one transaction per local block. It excludes simulation, admission, commit and network waits. The test requires identical gas, fees and transaction sizes across trials. The synthetic signing keys are generated anew on each benchmark run.

## Injective rehearsal

The [runner](injective/run.sh) builds a disposable copy of [Injective](https://github.com/InjectiveFoundation/injective-core/tree/6632cef271f7482f39f9c5d4b085adc1370e8b7e) with the native v8 adapter, an adapted `08-wasm` keeper and the same metered Go queries as the v10 test. Installing that host would require a partner binary upgrade. The test uses local chain `injective-777` and [selected testnet parameters](../../tests/injective-probabilistic-lifecycle/evidence/network-snapshot/capture.json) from `injective-888` at height 143,753,794. The pinned binary differs from the node that reported those parameters. Its genesis validation requires the expedited deposit to exceed the regular one so we add one atomic unit to the expedited deposit.

Run from this directory with the tools above plus Git, jq and Python 3. The runner writes the benchmark CSV files to the new directory. CI omits `--benchmark` to run the block tests once.

```sh
out="$(mktemp -d)/injective"
./injective/run.sh "$out" --benchmark
```

The [signed transactions](results/injective-transactions.csv) use the same histories as the v10 comparison. The table uses 5,376 pools. It excludes bootstrap and channel setup. The test generates fresh signing keys so gas can vary slightly between runs. Simulation, `CheckTx`, `ReCheckTx`, proposal handling and execution must succeed. The test checks the fee debited at 0.0000000005 INJ per gas requested with a 1.8× simulation multiplier.

| Workload | Native gas | Hybrid gas | Native txs | Hybrid txs |
|---|---:|---:|---:|---:|
| One mainnet body | 12.47M | 7.74M | 5 | 1 |
| Four bodies | 15.62M | 8.47M | 5 | 1 |
| Epoch transition including certificate and stake | 195.92M | 22.03M | 91 | 3 |
| ICS-20 receive | 249,660 | 267,997 | 1 | 1 |
| ICS-20 timeout | 182,342 | 205,419 | 1 | 1 |

### Block capacity

The [packed blocks](results/injective-blocks.csv) use copies of one client so each update can change its own state. With the usual 1.8× gas margin the 150 million gas budget admitted ten ordinary updates or seven epoch transitions. With a 1.05× margin it admitted twelve transitions. Each transition starts with the certificate and stake already installed.

| Updates per block | Admission | Finalize and commit |
|---|---:|---:|
| 10 ordinary | 392 ms | 308 ms |
| 7 transitions | 1,313 ms | 1,324 ms |
| 12 transitions | 2,384 ms | 2,267 ms |
| 7 transitions and 7 ordinary | 1,536 ms | 1,562 ms |

These are medians of five trials after warmup on an Apple M5 with `GOMAXPROCS=1`. They exclude networking and consensus. Even at similar requested gas, epoch transitions took much longer. Measure them on validator hardware before setting charges. Filling a block this way requires independent clients.

The [limit tests](results/injective-limits.csv) use signed synthetic blocks. Seven 90,112-byte bodies fit in a single 843,209-byte transaction and used 21.87 million gas. Eight exceeded the contract's message limit. Corrupting only the last descendant signature in the seven-body case cost 17.45 million gas in forced execution. The median admission check for that invalid transaction took 168 ms. Admission rejected both invalid cases and neither changed the client. Separate tests with twelve pools reached 128 headers or 97 bodies. The fixtures exercise verification work without replaying ledger validity.

### Governance and state sync

The [governance test](injective/probe/migration_test.go) sends two transfers on an open channel. A local validator votes to store v2 and migrate the existing v1 client. The test advances block time past the vote. The proposal exceeded the 75 million gas cap at 1.8× and passed at 1.3× with 67.58 million requested.

In a separate run governance upgrades v2 to [ArbitraryEra](contract/src/arbitrary_era.rs) without changing the binary. The fictional fork adds the parent height to the signed header and changes the protocol major to 99. The v2 decoder rejects it. Migration replaces the version record with an activation schedule and discards unsettled verification work. An old-format update passed admission during the voting period and failed recheck after migration. The original client and channel stayed in use with two transfers pending. One was acknowledged and the other timed out and refunded the sender. A [second test](simapp/client_test.go) activates the fork partway through a proof and checks rollback of an invalid migration.

On restart the SDK has an empty header until the next commit. The [host patch](injective/admission.go) recovers the committed height and time for admission. A fresh process completes both transfers after reopening the database. The [snapshot test](injective/probe/snapshot_test.go) restores the ABCI chunks into an empty database in another process. It checks the app hash, advances one block and completes both transfers. Restoring contract code requires the `08-wasm` snapshot extension. This tests application state sync locally without peer discovery or chunk transport.

### Packet traffic and storage

The [packet test](injective/probe/traffic_test.go) queues ten signed sends from one account. A synthetic Cardano block authenticates ten acknowledgements and ten incoming packet commitments across two lanes. Both clients process all twenty claims in one Injective block. The test checks balances, receipts, acknowledgements and cleared commitments. With twelve pools the claims cost 4.10 million gas in Wasm and 3.73 million in Go. Including the epoch update, the relayer paid 0.00969 INJ and 0.01459 INJ respectively. This excludes the ten user sends and Cardano fees. A separate test confirms that once Injective admits an update it rejects a conflicting update to the same height both before and after commit.

The [five-pool replay](injective/probe/replay_test.go) checks all 78 checkpoints across three epoch transitions against the captured devnet hashes and timestamps. The [client keys and values](results/injective-storage.csv) grew from 4,084 to 117,610 bytes. Pruning 66 expired checkpoints reduced this to 22,613 bytes. Live proofs could not be pruned. The [IBC v8 genesis test](injective/probe/export_test.go) compares every key and value after export and import before and after pruning. It also covers 12 and 5,376 pools. Logical bytes exclude database history and indexes.

The pinned [Hermes decoder](https://github.com/cardano-foundation/hermes-relayer/blob/1bc28bd58228db771f0c507570bc8694d642288d/crates/relayer/src/client_state.rs#L99-L118) accepts the native client and rejects `/ibc.lightclients.wasm.v1.ClientState`. Giving its generic update encoder a known client ID and prepared data works. The [optional test](injective/check-hermes.sh) passes updates and packet messages through the Hermes library before Injective signs and executes them. With the `relayer` submodule initialized and Rust 1.98.1 installed, run `./injective/check-hermes.sh "$out"` after the benchmark. A live latency comparison needs an adapter for client and consensus state discovery, proof preparation and [native client queries](https://github.com/cardano-foundation/hermes-relayer/blob/1bc28bd58228db771f0c507570bc8694d642288d/crates/relayer/src/chain/cosmos.rs#L1350-L1365).

## Individual keeper calls

[The capacity test](simapp/capacity_test.go) uses 12 signing pools and varies the number of non-producing pools. Each column is a separate keeper call in millions of gas. The cross-epoch call processes six small blocks followed by 24 headers. The next call processes one block and 24 headers. Both calls supply raw blocks and therefore load all bindings. Unchanged pool identities and VRF bindings are shared across checkpoints.

| Registered pools | Create | Install certified table | Cross epoch | Next update |
|---:|---:|---:|---:|---:|
| 12 | 0.67 | 0.12 | 6.36 | 5.31 |
| 2,500 | 7.03 | 2.96 | 9.02 | 7.39 |
| 5,376 | 14.35 | 6.25 | 12.12 | 9.81 |

Each call runs under the core's 26 million gas work budget. The capacity fixture uses synthetic stake, stable VRF bindings and an active slot coefficient of one. A separate signed chain uses `1/20` with slots independently selected by Go. The 5,376-pool bootstrap was 643,447 bytes before transaction framing. It used a small synthetic certificate. The separate 2,671-pool bootstrap with the mainnet certificate used 16.81 million gas and sent 40,511 bytes to the host. These measurements exclude admission, relaying and block inclusion. They do not establish mainnet feasibility or Injective fees.

The following medians are milliseconds over 100 trials after warmup on an Apple M5 with `GOMAXPROCS=1`. The harness rotates the order and discards each trial's writes. The block rows measure staging one captured block. The certificate rows measure a signing-anchor transition. The native control checks the individual input directly. Wasm also loads client state and follows authenticated transactions. The workloads differ, so the timing ratio cannot isolate VM overhead.

| Workload | Native verify | Wasm verify | Keeper update | Update gas | Go query bytes |
|---|---:|---:|---:|---:|---:|
| Mainnet 7,981,223 | 0.455 | 3.339 | 7.678 | 413,832 | 1,824 |
| Same block, opening | 0.880 | 2.747 | 6.127 | 404,663 | 1,824 |
| Preprod 5,183,974 | 1.008 | 7.887 | 18.141 | 472,147 | 1,825 |
| Same block, opening | 1.286 | 3.636 | 8.210 | 415,702 | 1,825 |
| Mithril 661 | 105.061 | 110.378 | 115.917 | 11,476,365 | 41,147 |
| Mithril 671 | 119.854 | 125.695 | 140.107 | 11,909,382 | 46,431 |

The keeper calls `VerifyClientMessage` before classification and state application. The read-only verification query cannot persist its result. The contract replays the transition during application without repeating the native signature queries. Epoch 660 supplies the signing anchor for 661. Epoch 671 is an independent pinned vector.

## Limits

The five-pool replay uses accelerated devnet clocks and a local Mithril network. Pool registrations and retirements still use synthetic tests. The captured mainnet blocks and mainnet certificates are separate fixtures. The [transfer capture](simapp/testdata/README.md#transfer-across-a-contract-migration) starts with an open test channel and a trusted Cosmos checkpoint on Cardano. It uses a local authority and manual relaying. Partner governance, the Tendermint update path and Hermes still need testing together.

The client uses a fixed epoch schedule. It limits each operation to 900,000 message bytes and each observation to 97 bodies and 128 headers including the bodies. All settlement headers must fit in one call. The single candidate can be displaced by competing updates. Stress large changes to pool registrations and measure sustained contention and physical storage growth before deployment.

Recreate test clients from builds that predate certified bootstrap. Certificate records are now indexed by the epoch that uses the stake. The test checks the configured authority and rejects unauthorized calls. Whoever controls that authority can replace the verification rules. Delegating it would put the delegate in the bridge's trust model. This experiment grants no permissions on any chain.

## Before production

Package and version the native query interface for the partner application. Specify encodings, limits, errors and charges. Calibrate gas against validator hardware and the partner’s block time budget. Run a live relay with Cardano, Injective and Hermes. Verify state sync over the network and measure transfer latency and fees on both chains.

A native client needs a migration plan covering IDs, connections, channels, pending packets and stored verification state. Define upgrade authority and corrective migrations. Pin the build environment and normalize paths so independent builds produce identical checksums.
