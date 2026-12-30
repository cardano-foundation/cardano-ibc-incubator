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

[CI](../../.github/workflows/hybrid-light-client.yml) runs the Rust threshold tests and both contracts through Cosmos SDK 0.53.3, ibc-go and `08-wasm` v10.2.0 and wasmvm v2.2.3. The optional benchmark also rewrites [the measurements](results/baseline.json). No node is needed.

## Local results

[The capacity test](simapp/capacity_test.go) uses 12 signing pools and varies the number of non-producing pools. Each column is a separate keeper call in millions of gas. The cross-epoch call processes six small blocks followed by 24 headers. The next call processes one block and 24 headers. Unchanged pool identities and VRF bindings are shared across checkpoints.

| Registered pools | Create | Install certified table | Cross epoch | Next update |
|---:|---:|---:|---:|---:|
| 12 | 0.19 | 0.12 | 6.36 | 5.31 |
| 2,500 | 6.40 | 2.96 | 9.27 | 7.34 |
| 5,376 | 13.59 | 6.26 | 12.67 | 9.70 |

Each call runs under the core's 26 million gas work budget. The capacity fixture uses synthetic stake, stable VRF bindings and an active slot coefficient of one. A separate signed chain uses `1/20` with slots independently selected by Go. The 5,376-pool bootstrap was about 641 KB before transaction framing. These measurements exclude admission, relaying and block inclusion. They do not establish mainnet feasibility or Injective fees.

The following medians are milliseconds over 100 trials after warmup on an Apple M5 with `GOMAXPROCS=1`. The harness rotates the order and discards each trial's writes. The block rows measure staging one captured block. The certificate rows measure a signing-anchor transition. The native control checks the individual input directly. Wasm also loads client state and follows authenticated transactions. The workloads differ, so the timing ratio cannot isolate VM overhead.

| Workload | Native verify | Wasm verify | Keeper update | Update gas | Go query bytes |
|---|---:|---:|---:|---:|---:|
| Mainnet 7,981,223 | 0.425 | 3.336 | 7.684 | 413,547 | 1,824 |
| Same block, opening | 0.812 | 2.749 | 6.134 | 404,377 | 1,824 |
| Preprod 5,183,974 | 0.971 | 7.894 | 18.213 | 471,845 | 1,825 |
| Same block, opening | 1.146 | 3.642 | 8.222 | 415,407 | 1,825 |
| Mithril 661 | 70.997 | 76.251 | 82.426 | 11,476,351 | 41,147 |
| Mithril 671 | 74.937 | 80.847 | 87.067 | 11,909,535 | 46,431 |

The keeper calls `VerifyClientMessage` before classification and state application. The read-only verification query cannot persist its result. The contract replays the transition during application without repeating the native signature queries. Epoch 660 supplies the signing anchor for 661. Epoch 671 is an independent pinned vector.

## Limits

This is an experiment. The continuous history test uses synthetic blocks and certificates. The captured mainnet blocks and certificates are separate fixtures. Production needs differential replay against the native client across real epoch boundaries and transfers, acknowledgements and timeouts with a migration in flight.

The client uses a fixed epoch schedule. It limits each operation to 900,000 message bytes and each observation to 97 bodies and 128 headers including the bodies. All settlement headers must fit in one call. The single candidate can be displaced by competing updates. Test worst-case body sizes, changes to many pool registrations, contention and storage growth before deployment.

The original epoch 661 query needed 92,838 bytes. The VM accepts 65,536. The contract caps Snappy-compressed signatures at 47,250 bytes. Go checks the expanded length against 96 KiB before allocating. A larger valid certificate could still block progress. Replay a broad corpus and provide a bounded alternative before relying on this interface.

The [pinned Injective build](../../tests/injective-probabilistic-lifecycle/prepare.sh) uses an [IBC v8 fork](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/go.mod#L343). Its [app](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/injective-chain/app/app.go#L1402) wires ordinary CosmWasm. It would need a compatible `08-wasm` host and the crypto queries first. This is a source check. We have not run the client on Injective.

The migration test checks the configured authority and rejects unauthorized calls. Whoever controls that authority can replace the verification rules. Delegating it would put the delegate in the bridge's trust model. This experiment grants no permissions on any chain.

## Before production

Package and version the native query interface for the partner application. Specify encodings, limits, errors and charges. Calibrate gas on complete transactions. Test competing updates, `CheckTx`, `ReCheckTx`, restart and snapshot restoration.

A native client needs a migration plan covering IDs, connections, channels, pending packets and stored verification state. Define upgrade authority and corrective migrations. Pin the build environment and normalize paths so independent builds produce identical checksums.
