# Hybrid Cardano client for `08-wasm`

Changing how the native client reads a block requires a partner binary upgrade. In this experiment [the contract](contract/src) owns the Cardano state machine and IBC decisions. The [Go host](simapp/host_test.go) checks Ed25519, KES, VRF and Mithril STM cryptography. It has no pool registry, stake table or settlement policy. Rust derives the leader threshold from the authenticated stake and checks the verified VRF output against it.

The [migration test](simapp/client_test.go) stages block 4 from the [devnet capture](../../tests/cardano-hard-fork/evidence/node-upgrade.json). The first contract rejects a compact opening for block 5. After an authorized `MsgMigrateContract` the same client can extend that candidate using the opening. A [second test](simapp/chain_test.go) migrates a client with a settled packet commitment and verifies the proof again. The Go binary stays running. This exercises a change to the block witness within Conway. A new cryptographic primitive would still need host support.

## What the client verifies

The creator trusts one consistent starting checkpoint. It includes the network schedule, chain point, running nonces, pool registrations, production history, operational certificate counters, stake distribution, Mithril signing anchor and live bridge outputs. The initial stake root checks consistency with the supplied table. The operator must authenticate this starting data independently.

A `certificate` authenticates the next signing anchor and stake root. A `stake` message supplies the complete table in pool ID order. The contract reconstructs the Mithril root before using any of those weights. A block that crosses an epoch needs the new table even when the block is only a settlement descendant. Neither message advances the IBC height.

An `observe` message supplies full blocks or compact openings through a proposed checkpoint followed by signed descendant headers. Each block must follow the previous hash, height and slot. The client derives the epoch nonce, checks the producer and follows pool certificates, HostState and packet lanes through the authenticated transactions. The alternative `stage`, `extend` and `settle` sequence splits the bodies across calls. The candidate hash binds each continuation. There is one replaceable candidate per client.

Publishing requires at least 24 descendants, five qualified producers and 511 basis points of capped stake. The [qualification rules](../../docs/probabilistic-light-client.md) include the six-month registration cutoff and production in the previous five completed epochs. Descendants update a temporary copy. Only the checkpoint becomes available to `timestamp_at_height`, `verify_membership` and `verify_non_membership`.

[Proof verification](contract/src/proofs.rs) checks the path, height, delay and sparse Merkle root. Transfer packets use the authenticated lane for that sequence. [Handshake tests](simapp/handshake_test.go) compare committed Plutus Data against ibc-go's protobuf connection, channel and Tendermint states.

A `challenge` or `challenge_staged` must establish a conflicting settled history from a retained checkpoint. A `challenge_certificate` must show conflicting signed messages under the same Mithril anchor. Either freezes the client. Recovery through `MigrateClientStore` requires a frozen or expired subject and a newer active substitute with compatible rules, checksum and counters. It invalidates old proofs and restarts proof delays. A `prune` message releases an expired or discarded checkpoint and any registry or epoch data it was the last to reference.

## Reproduce

Use Go 1.26.11 or later with CGO, a C compiler and rustup. Run from this directory.

```sh
rustup toolchain install 1.85.0 --profile minimal --target wasm32-unknown-unknown
./run.sh
./run.sh --benchmark
```

[CI](../../.github/workflows/hybrid-light-client.yml) runs the Rust threshold tests and both contracts through Cosmos SDK 0.53.3, ibc-go and `08-wasm` v10.2.0 and wasmvm v2.2.3. The optional benchmark rewrites the [signed transaction results](results/transactions.json) and [individual verification measurements](results/baseline.json). No node is needed.

## Signed transactions against native Go

The [comparison](simapp/comparison_test.go) runs the repository's [native v10 adapter](../../cosmos/cardano-probabilistic-light-client-v10) and the hybrid client on separate copies of ibc-go's local app. Each starts from the same trusted checkpoint. Both must publish the expected height, hash, timestamp, epoch and host root. They must accept the same packet proofs and reject a wrong value and a wrong path. An ICS-20 receive must credit the recipient and a timeout must refund an escrowed transfer.

Each pair lists **native Go / hybrid**. Block updates include every transaction through publication of a usable proof height. The block and packet rows use 5,376 pools. The mainnet certificates are independent updates. Go receives the original certificate JSON. The hybrid client receives the signed fields and a compressed signature.

| Workload | Txs | Gas (millions) | Fee (`stake`) | Fee change | Execution (ms) |
|---|---:|---:|---:|---:|---:|
| One empty block | 5 / 1 | 11.258 / 10.067 | 337,738 / 302,005 | -10.6% | 27.3 / 153.5 |
| One mainnet body | 5 / 1 | 12.431 / 10.214 | 372,938 / 306,414 | -17.8% | 31.0 / 157.4 |
| Four bodies | 5 / 1 | 15.574 / 10.943 | 467,237 / 328,282 | -29.7% | 32.7 / 161.1 |
| One large body | 5 / 1 | 15.003 / 10.542 | 450,095 / 316,277 | -29.7% | 32.3 / 166.2 |
| Epoch transition | 91 / 3 | 193.698 / 22.316 | 5,811,145 / 669,501 | -88.5% | 411.9 / 601.2 |
| ICS-20 receive | 1 / 1 | 0.186 / 0.205 | 5,583 / 6,144 | +10.0% | 1.2 / 2.0 |
| ICS-20 timeout | 1 / 1 | 0.132 / 0.156 | 3,968 / 4,669 | +17.7% | 1.4 / 1.8 |
| Mithril 661 | 1 / 1 | 12.870 / 12.079 | 386,107 / 362,383 | -6.1% | 80.0 / 87.4 |
| Mithril 671 | 1 / 1 | 13.507 / 12.583 | 405,226 / 377,491 | -6.8% | 88.1 / 94.5 |

The receive includes a membership proof that cost 15,659 / 27,913 gas on its own. The timeout includes a non-membership proof that cost 15,659 / 26,188 gas on its own.

The hybrid client paid lower update fees but took longer to execute as the registry grew. For the same one-block workload the hybrid median rose from 23.8 ms at 12 pools to 84.2 ms at 2,500 and 157.4 ms at 5,376. [Loading a checkpoint](contract/src/store.rs) unpacks the registry and the contract executes the transition during both verification and application. Gas calibration needs to account for this before a partner sets fees.

Both clients check the same compact bodies and 24 signed descendants per update. The [fixture](simapp/comparison_fixture_test.go) uses 12 signing pools, a `1/20` active slot coefficient and synthetic headers. The one-block case reuses the body of mainnet block 7,981,223. The four-block case uses [Pallas](../../scripts/benchmarks/cardano-block-openings/README.md) bodies `babbage4` through `babbage7`. The large case uses `babbage9`. These bodies exercise decoding and state tracking on the synthetic chain. They do not form a continuous mainnet history.

The epoch row includes a small test Mithril certificate, the new stake table and the first block with a bridge transaction. Native Go uploads 42 pages of 128 rows and advances settlement credit in 42 steps. It then activates the epoch and publishes the checkpoint. Block appends use [Hermes' packing limits](https://github.com/cardano-foundation/hermes-relayer/blob/1bc28bd58228db771f0c507570bc8694d642288d/crates/relayer/src/chain/cardano/staging.rs#L489-L556) of four blocks per message and four append messages per transaction. The hybrid client submits the certificate, table and observation in three transactions. Bootstrap and channel setup are excluded.

The [app](simapp/comparison_app_test.go) requests 120% of simulated gas. At `0.025stake` per unit of requested gas it rounds each fee up to a whole coin. It checks the signer's balance after each commit. These are local test coins. Partner fees depend on the chain's gas schedule, host query charges and relayer settings.

[All results](results/transactions.json) include the 12 and 2,500 pool cases, signed bytes, peak transaction gas, `CheckTx` time and isolated proof costs. Times are medians of 11 trials after one warmup on an Apple M5 with `GOMAXPROCS=1`. Each trial starts fresh apps. The harness alternates which client runs first. Execution sums `FinalizeBlock` time for one transaction per local block. It excludes simulation, admission, commit and network waits. The test requires identical gas, fees and transaction sizes across trials. The synthetic signing keys are generated anew on each benchmark run.

## Individual keeper calls

[The capacity test](simapp/capacity_test.go) uses 12 signing pools and varies the number of non-producing pools. Each column is a separate keeper call in millions of gas. The cross-epoch call processes six small blocks followed by 24 headers. The next call processes one block and 24 headers. Unchanged pool identities and VRF bindings are shared across checkpoints.

| Registered pools | Create | Install certified table | Cross epoch | Next update |
|---:|---:|---:|---:|---:|
| 12 | 0.19 | 0.12 | 6.35 | 5.31 |
| 2,500 | 6.40 | 2.96 | 9.27 | 7.34 |
| 5,376 | 13.60 | 6.25 | 12.67 | 9.70 |

Each call runs under the core's 26 million gas work budget. The capacity fixture uses synthetic stake, stable VRF bindings and an active slot coefficient of one. A separate signed chain uses `1/20` with slots independently selected by Go. The 5,376-pool bootstrap was about 641 KB before transaction framing. These measurements exclude admission, relaying and block inclusion. They do not establish mainnet feasibility or Injective fees.

The following medians are milliseconds over 100 trials after warmup on an Apple M5 with `GOMAXPROCS=1`. The harness rotates the order and discards each trial's writes. The block rows measure staging one captured block. The certificate rows measure a signing-anchor transition. The native control checks the individual input directly. Wasm also loads client state and follows authenticated transactions. The workloads differ, so the timing ratio cannot isolate VM overhead.

| Workload | Native verify | Wasm verify | Keeper update | Update gas | Go query bytes |
|---|---:|---:|---:|---:|---:|
| Mainnet 7,981,223 | 0.426 | 3.336 | 7.644 | 413,549 | 1,824 |
| Same block, opening | 0.801 | 2.737 | 6.084 | 404,379 | 1,824 |
| Preprod 5,183,974 | 0.966 | 7.852 | 17.960 | 471,847 | 1,825 |
| Same block, opening | 1.135 | 3.628 | 8.182 | 415,409 | 1,825 |
| Mithril 661 | 70.413 | 76.234 | 82.387 | 11,476,351 | 41,147 |
| Mithril 671 | 74.427 | 80.465 | 87.064 | 11,909,535 | 46,431 |

The keeper calls `VerifyClientMessage` before classification and state application. The read-only verification query cannot persist its result. The contract replays the transition during application without repeating the native signature queries. Epoch 660 supplies the signing anchor for 661. Epoch 671 is an independent pinned vector.

## Limits

This is an experiment. The continuous history test uses synthetic headers and certificates. The captured mainnet blocks and certificates are separate fixtures. Production needs differential replay against the native client across real epoch boundaries and transfers, acknowledgements and timeouts with a migration in flight.

The client uses a fixed epoch schedule. It limits each operation to 900,000 message bytes and each observation to 97 bodies and 128 headers including the bodies. All settlement headers must fit in one call. The single candidate can be displaced by competing updates. Test worst-case body sizes, changes to many pool registrations, contention and storage growth before deployment.

The original epoch 661 query needed 92,838 bytes. The VM accepts 65,536. The contract caps Snappy-compressed signatures at 47,250 bytes. Go checks the expanded length against 96 KiB before allocating. A larger valid certificate could still block progress. Replay a broad corpus and provide a bounded alternative before relying on this interface.

The [pinned Injective build](../../tests/injective-probabilistic-lifecycle/prepare.sh) uses an [IBC v8 fork](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/go.mod#L343). Its [app](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/injective-chain/app/app.go#L1402) wires ordinary CosmWasm. It would need a compatible `08-wasm` host and the crypto queries first. This is a source check. We have not run the client on Injective.

The migration test checks the configured authority and rejects unauthorized calls. Whoever controls that authority can replace the verification rules. Delegating it would put the delegate in the bridge's trust model. This experiment grants no permissions on any chain.

## Before production

Package and version the native query interface for the partner application. Specify encodings, limits, errors and charges. Calibrate gas on complete transactions. Test competing updates, `CheckTx`, `ReCheckTx`, restart and snapshot restoration.

A native client needs a migration plan covering IDs, connections, channels, pending packets and stored verification state. Define upgrade authority and corrective migrations. Pin the build environment and normalize paths so independent builds produce identical checksums.
