# Hybrid Cardano client for `08-wasm`

Changing how the native client reads a block requires a partner binary upgrade. In this experiment [the contract](contract/src) owns the Cardano state machine and IBC decisions. The [Go host](simapp/host_test.go) checks Ed25519, KES, VRF and Mithril STM cryptography. It has no pool registry, stake table or settlement policy. Rust derives the leader threshold from the authenticated stake and checks the verified VRF output against it.

The [migration test](simapp/client_test.go) stages block 4 from the [devnet capture](../../tests/cardano-hard-fork/evidence/node-upgrade.json). The first contract rejects a compact opening for block 5. After an authorized `MsgMigrateContract` the same client can extend that candidate using the opening. A [second test](simapp/chain_test.go) migrates a client with a settled packet commitment and verifies the proof again. The Go binary stays running. This exercises a change to the block witness within Conway. A new cryptographic primitive would still need host support.

## What the client verifies

The creator trusts one consistent starting checkpoint. It includes the network schedule, chain point, running nonces, pool registrations, production history, operational certificate counters, stake distribution, Mithril signing anchor and live bridge outputs. The initial stake root checks consistency with the supplied table. The operator must authenticate this starting data independently.

A `certificate` authenticates the next signing anchor and stake root. A `stake` message supplies the complete table in pool ID order. The contract reconstructs the Mithril root before using any of those weights. A block that crosses an epoch needs the new table even when the block is only a settlement descendant. Neither message advances the IBC height.

An `observe` message supplies full blocks or compact openings through a proposed checkpoint followed by signed descendant headers. Each block must follow the previous hash, height and slot. The client derives the epoch nonce, checks the producer and follows pool certificates, HostState and packet lanes through the authenticated transactions. The alternative `stage`, `extend` and `settle` sequence splits the bodies across calls. The candidate hash binds each continuation. There is one replaceable candidate per client.

Publishing requires at least 24 descendants, five qualified producers and 511 basis points of capped stake. The [qualification rules](../../docs/probabilistic-light-client.md) include the six-month registration cutoff and production in the previous five completed epochs. Descendants update a temporary copy. Only the checkpoint becomes available to `timestamp_at_height`, `verify_membership` and `verify_non_membership`.

[Proof verification](contract/src/proofs.rs) checks the path, height, delay and sparse Merkle root. Transfer packets use the authenticated lane for that sequence. [Handshake tests](simapp/handshake_test.go) compare committed Plutus Data against ibc-go's protobuf connection, channel and Tendermint states.

When an `observe` stays in one epoch and every block uses a compact opening without witnesses, the contract reads only the [binding pages](contract/src/registry.rs) for the block and header issuers. Each page holds up to 64 pools. The contract still sums every stake amount and carries every row into the next snapshot. The [replay test](simapp/registry_test.go) compares the entire client store against full blocks after each update.

Raw blocks, disclosed witnesses and epoch crossings use the complete registry. At rollover a pool with at most 0.5% of stake always receives its full share because the credit cap increases by 0.5 percentage points. The contract skips the cap calculation for those pools and reduces stake fractions before doing arbitrary-precision arithmetic.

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
| One empty block | 5 / 1 | 11.259 / 7.575 | 337,789 / 227,241 | -32.7% | 21.4 / 26.7 |
| One mainnet body | 5 / 1 | 12.433 / 7.722 | 372,989 / 231,672 | -37.9% | 22.0 / 30.7 |
| Four bodies | 5 / 1 | 15.576 / 8.453 | 467,287 / 253,594 | -45.7% | 25.2 / 33.8 |
| One large body | 5 / 1 | 15.004 / 8.053 | 450,144 / 241,588 | -46.3% | 23.2 / 39.4 |
| Epoch transition | 91 / 3 | 193.811 / 21.868 | 5,814,536 / 656,040 | -88.7% | 400.6 / 421.8 |
| ICS-20 receive | 1 / 1 | 0.186 / 0.205 | 5,584 / 6,148 | +10.1% | 1.2 / 1.9 |
| ICS-20 timeout | 1 / 1 | 0.132 / 0.156 | 3,970 / 4,674 | +17.7% | 0.9 / 1.6 |
| Mithril 661 | 1 / 1 | 12.870 / 12.079 | 386,107 / 362,383 | -6.1% | 78.3 / 91.9 |
| Mithril 671 | 1 / 1 | 13.507 / 12.583 | 405,226 / 377,491 | -6.8% | 85.7 / 99.9 |

The receive includes a membership proof that cost 15,683 / 27,990 gas on its own. The timeout includes a non-membership proof that cost 15,683 / 26,261 gas on its own.

The hybrid one-block median was 23.2 ms at 12 pools, 28.2 ms at 2,500 and 30.7 ms at 5,376. [Before indexing](https://github.com/cardano-foundation/cardano-ibc-incubator/blob/e05f501c54a3920ff21e0bfafe4456aba056df8c/experiments/hybrid-light-client/results/transactions.json) the 5,376-pool case took 157.4 ms and used 10.214 million gas. The new run spent 3.98 ms per million gas for that update against 1.77 ms in Go. For an epoch transition the figures were 19.29 and 2.07 ms. Lower fees alone do not establish that validators can process a full block within the partner chain's time budget.

Both clients check the same compact bodies and 24 signed descendants per update. The [fixture](simapp/comparison_fixture_test.go) uses 12 signing pools, a `1/20` active slot coefficient and synthetic headers. The one-block case reuses the body of mainnet block 7,981,223. The four-block case uses [Pallas](../../scripts/benchmarks/cardano-block-openings/README.md) bodies `babbage4` through `babbage7`. The large case uses `babbage9`. These bodies exercise decoding and state tracking on the synthetic chain. They do not form a continuous mainnet history.

The epoch row includes a small test Mithril certificate, the new stake table and the first block with a bridge transaction. Native Go uploads 42 pages of 128 rows and advances settlement credit in 42 steps. It then activates the epoch and publishes the checkpoint. Block appends use [Hermes' packing limits](https://github.com/cardano-foundation/hermes-relayer/blob/1bc28bd58228db771f0c507570bc8694d642288d/crates/relayer/src/chain/cardano/staging.rs#L489-L556) of four blocks per message and four append messages per transaction. The hybrid client submits the certificate, table and observation in three transactions. Bootstrap and channel setup are excluded.

The [app](simapp/comparison_app_test.go) requests 120% of simulated gas. At `0.025stake` per unit of requested gas it rounds each fee up to a whole coin. It checks the signer's balance after each commit. These are local test coins. Partner fees depend on the chain's gas schedule, host query charges and relayer settings.

[All results](results/transactions.json) include the 12 and 2,500 pool cases, signed bytes, peak gas used and requested per transaction, `CheckTx` time and isolated proof costs. Times are medians of 11 trials after one warmup on an Apple M5 with `GOMAXPROCS=1`. Each trial starts fresh apps. The harness alternates which client runs first. Execution sums `FinalizeBlock` time for one transaction per local block. It excludes simulation, admission, commit and network waits. The test requires identical gas, fees and transaction sizes across trials. The synthetic signing keys are generated anew on each benchmark run.

## Individual keeper calls

[The capacity test](simapp/capacity_test.go) uses 12 signing pools and varies the number of non-producing pools. Each column is a separate keeper call in millions of gas. The cross-epoch call processes six small blocks followed by 24 headers. The next call processes one block and 24 headers. Both calls supply raw blocks and therefore load all bindings. Unchanged pool identities and VRF bindings are shared across checkpoints.

| Registered pools | Create | Install certified table | Cross epoch | Next update |
|---:|---:|---:|---:|---:|
| 12 | 0.19 | 0.12 | 6.35 | 5.31 |
| 2,500 | 6.58 | 2.97 | 9.02 | 7.39 |
| 5,376 | 13.96 | 6.26 | 12.12 | 9.82 |

Each call runs under the core's 26 million gas work budget. The capacity fixture uses synthetic stake, stable VRF bindings and an active slot coefficient of one. A separate signed chain uses `1/20` with slots independently selected by Go. The 5,376-pool bootstrap was about 641 KB before transaction framing. These measurements exclude admission, relaying and block inclusion. They do not establish mainnet feasibility or Injective fees.

The following medians are milliseconds over 100 trials after warmup on an Apple M5 with `GOMAXPROCS=1`. The harness rotates the order and discards each trial's writes. The block rows measure staging one captured block. The certificate rows measure a signing-anchor transition. The native control checks the individual input directly. Wasm also loads client state and follows authenticated transactions. The workloads differ, so the timing ratio cannot isolate VM overhead.

| Workload | Native verify | Wasm verify | Keeper update | Update gas | Go query bytes |
|---|---:|---:|---:|---:|---:|
| Mainnet 7,981,223 | 0.469 | 3.396 | 7.873 | 413,832 | 1,824 |
| Same block, opening | 0.965 | 2.851 | 6.450 | 404,663 | 1,824 |
| Preprod 5,183,974 | 1.028 | 7.981 | 18.369 | 472,147 | 1,825 |
| Same block, opening | 1.502 | 3.797 | 9.062 | 415,702 | 1,825 |
| Mithril 661 | 103.202 | 109.676 | 114.976 | 11,476,351 | 41,147 |
| Mithril 671 | 112.236 | 117.029 | 126.103 | 11,909,535 | 46,431 |

The keeper calls `VerifyClientMessage` before classification and state application. The read-only verification query cannot persist its result. The contract replays the transition during application without repeating the native signature queries. Epoch 660 supplies the signing anchor for 661. Epoch 671 is an independent pinned vector.

## Limits

This is an experiment. The continuous history test uses synthetic headers and certificates. The captured mainnet blocks and certificates are separate fixtures. Production needs differential replay against the native client across real epoch boundaries and transfers, acknowledgements and timeouts with a migration in flight.

The client uses a fixed epoch schedule. It limits each operation to 900,000 message bytes and each observation to 97 bodies and 128 headers including the bodies. All settlement headers must fit in one call. The single candidate can be displaced by competing updates. Test worst-case body sizes, changes to many pool registrations, contention and storage growth before deployment.

The original epoch 661 query needed 92,838 bytes. The VM accepts 65,536. The contract caps Snappy-compressed signatures at 47,250 bytes. Go checks the expanded length against 96 KiB before allocating. A larger valid certificate could still block progress. Replay a broad corpus and provide a bounded alternative before relying on this interface.

The [pinned Injective build](../../tests/injective-probabilistic-lifecycle/prepare.sh) uses an [IBC v8 fork](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/go.mod#L343). Its [app](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/injective-chain/app/app.go#L1402) wires ordinary CosmWasm. It would need a compatible `08-wasm` host and the crypto queries first.

The largest hybrid gas request was 15,099,606 for the epoch 671 certificate in the local app. The [recorded Injective testnet limit](../../tests/injective-probabilistic-lifecycle/evidence/network-snapshot/capture.json) was 75 million gas per transaction at height 143,753,794. This comparison only checks the size of the request. We have not run or calibrated the client on Injective.

The migration test uses the same indexed storage format in both contracts. Test clients from before the index was added need to be recreated. The test checks the configured authority and rejects unauthorized calls. Whoever controls that authority can replace the verification rules. Delegating it would put the delegate in the bridge's trust model. This experiment grants no permissions on any chain.

## Before production

Package and version the native query interface for the partner application. Specify encodings, limits, errors and charges. Calibrate gas on complete transactions. Test competing updates, `CheckTx`, `ReCheckTx`, restart and snapshot restoration.

A native client needs a migration plan covering IDs, connections, channels, pending packets and stored verification state. Define upgrade authority and corrective migrations. Pin the build environment and normalize paths so independent builds produce identical checksums.
