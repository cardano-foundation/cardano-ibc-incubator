# Can a Cardano client change its block decoder without a partner binary upgrade?

Yes, for the witness format tested here. The [migration test](simapp/client_test.go) installs a contract that accepts full blocks. It verifies block 4 from the [devnet capture](../../tests/cardano-hard-fork/evidence/node-upgrade.json) and rejects the compact opening for block 5. After `MsgStoreCode` and `MsgMigrateContract` the same client accepts that opening and retains both consensus records. The Go binary stays running. This exercises a transport change within Conway. It does not simulate a hard fork.

The [contract](contract/src) parses CBOR, checks the parent, producer and body commitment, and reconstructs Mithril's signed message. Each verification makes one read-only [Go query](simapp/host_test.go) for either Praos or Mithril STM verification. The contract advances its state only after ibc-go verifies the message. Changes to those native operations or their query interface still require a partner upgrade.

## Reproduce

Use Go 1.26.11 or later with CGO, a C compiler and rustup. Run from this directory.

```sh
rustup toolchain install 1.85.0 --profile minimal --target wasm32-unknown-unknown
./run.sh
./run.sh --benchmark
```

[CI](../../.github/workflows/hybrid-light-client.yml) runs `./run.sh` to build both contracts and test migration, signed blocks and Mithril certificates. The optional `--benchmark` run also rewrites [the measurements](results/baseline.json). No node or network connection is needed after the dependencies are installed.

## Local results

Median time in milliseconds. Query sizes exclude the VM wrapper. All six updates fit within the [26 million gas work budget](../../docs/probabilistic-light-client.md). The JSON also records p95 times and separate gas measurements.

| Workload | Native verify | Hybrid verify | Hybrid update | Update gas | Go query bytes |
|---|---:|---:|---:|---:|---:|
| Mainnet 7,981,223 | 0.430 | 1.299 | 2.757 | 262,523 | 1,887 |
| Same block, opening | 0.869 | 1.019 | 2.029 | 258,171 | 1,887 |
| Preprod 5,183,974 | 0.992 | 3.407 | 7.530 | 288,841 | 1,890 |
| Same block, opening | 1.308 | 1.325 | 2.720 | 261,624 | 1,890 |
| Mithril 661 | 73.040 | 78.082 | 80.776 | 11,370,416 | 41,147 |
| Mithril 671 | 76.838 | 82.576 | 85.994 | 11,800,874 | 46,431 |

Checking the header and body commitment of the two full blocks took 3.0 to 3.4 times as long through Wasm. Mithril verification took about 7% longer. Applying an update parses the input a second time because the verification query cannot write state. It does not repeat the signature checks.

The harness uses Cosmos SDK 0.53.3 with IBC and `08-wasm` v10.2.0 and wasmvm v2.2.3. Each row uses 100 timed trials after warmup on an Apple M5 with `GOMAXPROCS=1`. The harness rotates execution order and discards each trial's writes. Gas and query counts must repeat exactly.

Native measures the Go core directly. Hybrid verification includes reading the checkpoint and calling `VerifyClientMessage`. Hybrid update measures the entire `UpdateClient` keeper call including verification and storage. It excludes transaction admission and block inclusion.

The native opening path also decodes transactions. The prototype stops at the authenticated body commitment. Only compare the full block rows for equivalent work. Lower block gas here cannot establish a fee saving. The host charges are provisional and need calibration against CPU time.

## Limits

The epoch 661 certificate initially required a 92,838-byte VM query. The limit is 65,536. The harness now sends the signed parts and a Snappy-compressed signature. The contract caps compressed signatures at 47,250 bytes. Go checks the expanded length against 96 KiB before allocating. A larger valid signature could still block progress. Measure more epochs before relying on one query.

Blocks and certificates use independent checkpoints. Each block fixture pins its producer and nonce. Epoch 660 supplies the signing anchor for 661. Epoch 671 is a separate pinned vector. The two certificates produce the same stake roots and next anchors as Go. These independent checks cannot establish continuous settlement. Never deploy the probe as an IBC client.

The [pinned Injective build](../../tests/injective-probabilistic-lifecycle/prepare.sh) uses an [IBC v8 fork](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/go.mod#L343). Its [app](https://github.com/InjectiveFoundation/injective-core/blob/6632cef271f7482f39f9c5d4b085adc1370e8b7e/injective-chain/app/app.go#L1402) wires ordinary CosmWasm. It would need a compatible `08-wasm` host and the crypto queries first. This is a source check. We have not run the probe on Injective.

The migration test checks the configured authority and rejects unauthorized calls. Whoever controls that authority can replace the verification rules. Delegating it would put the delegate in the bridge's trust model. This experiment grants no permissions on any chain.

## Before production

- Implement the Cardano state machine across multiple producers and epochs. Track certified stake, nonce evolution, operational certificates, probabilistic settlement and challenges.
- Implement `timestamp_at_height`, `verify_membership` and `verify_non_membership`. Enforce expiry, misbehaviour detection, freezing, recovery and pruning.
- Package the Go host for the partner's application and IBC version. Version the query interface and specify encodings, parameters, limits, errors and gas charges. Test it against earlier contract versions.
- Plan the move from native clients. Account for client IDs, connections, channels, pending packets and stored verification state.
- Replay historical certificates and test the supported maximum sizes. Provide a bounded way to verify any required certificate that exceeds the single-query limit.
- Calibrate gas on the target chain using complete transactions including admission, storage and all state transitions.
- Follow continuous history across an epoch boundary. Exercise transfers, acknowledgements, timeouts and a contract migration with packets in flight.
- Test `CheckTx` and `ReCheckTx` with competing updates and a migration between admission and execution. Verify recovery after restart and snapshot restoration.
- Define who can change the rules, which clients they can migrate and how to correct a faulty release.
- Pin a release build environment and normalize embedded paths. Verify that independent builds produce identical Wasm checksums.
