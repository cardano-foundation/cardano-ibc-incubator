# Cardano Probabilistic Light Client Core

Only [snapshot storage version 2](../../docs/probabilistic-bounded-verification.md) is supported. Observations use bounded transactions.

To install the client in a Cosmos chain, start with the adapter for your chain’s ibc-go version. [ibc-go v8 integration](../cardano-probabilistic-light-client-v8/README.md#integration) · [ibc-go v10 integration](../cardano-probabilistic-light-client-v10/README.md#integration)

## Build the Mithril verifier

Hosts using `blst` must build with `CGO_ENABLED=1`. See the [Mithril verifier build requirements](../../docs/probabilistic-light-client.md#mithril-certified-stake).

For distributed amd64 binaries built with `blst`, set `CGO_CFLAGS="-O2 -D__BLST_PORTABLE__"` and `GOAMD64=v1` in the host build. Avoid CPU-specific compiler flags such as `-march=native`. The host build controls the C compiler flags for `blst`.

On Linux with Go, a C compiler and `qemu-user`, run `bash scripts/ci/check-blst-portability.sh` from the incubator checkout. It checks that a non-portable control fails without ADX and verifies signatures and mainnet certificates with and without ADX. The Gateway release job also tests its own packaged preparation binary. For a partner release, test the actual chain binary with its runtime libraries and retain the tested artifact hash. For example, run `qemu-x86_64 -cpu Nehalem ./injectived version`.

## Create a client

Once the adapter and its store are active on the host chain, use the ordinary Hermes client creation command. Gateway's bundled `prepare-client` builds the initial records and bounded imports from the configured Cardano node and history providers. The operator trusts those sources for the initial checkpoint, which must be at or after the creation of the bridge instance's HostState UTxO. Hermes submits and resumes the imports automatically. Keep the Gateway initialization cache volume across restarts.

Set a positive `max_clock_drift` and authenticate both `latest_checkpoint_slot` and `latest_checkpoint_timestamp` at the checkpoint. A consensus timestamp cannot supply a missing checkpoint cursor. The full collections are inputs to preparation. Only the bounded records belong in `ClientState` and `ConsensusState`. For the creation messages and bootstrap sequence, see [client initialization](../../docs/probabilistic-light-client.md#new-client).

## Upgrade an existing client

A compatible host upgrade keeps the original client stores and IDs, connections, channels, escrow and voucher denominations. Test the exact old and new binaries against existing state. Preserve the protobuf type URLs and store keys, verify that the new binary decodes historical state and specify when new verifier rules take effect. Apply any required app migration before normal operation resumes. The adapters support snapshot storage version `2`. Older inline records with `storage_version` set to `0` need a separately audited host migration or new clients and routes. The standard IBC `MsgUpgradeClient` operation is unsupported. See [host-chain software upgrades](../../docs/probabilistic-light-client.md#host-chain-software-upgrades).

For `v1.0.0`, coordinate the binary upgrade and remove the old host-continuity installer. Each retained, uncertified stake table needs a matching Mithril certificate before the client can use it for updates or proofs. A conflicting certificate freezes the client. If historical certificates are unavailable, recovery requires an authorized, certified substitute. Pending recoveries may need fresh authorization. Recovery can reuse the verified snapshot data in `SharedStoreKey`. [Recovery procedure](../../docs/probabilistic-client-recovery.md) · [Shared-store gas measurements](../../docs/probabilistic-bounded-verification.md)

Verification sessions expire using host block time. Restart an upload if a halt outlasts its remaining session lifetime. The client does not keep a host-wide observation clock.

## Core implementation

The `state` package owns header authentication, settlement qualification, checkpoint and epoch transitions, time checks, misbehaviour, recovery, and consensus metadata. Fix these rules here once for both adapters. The root package owns Cardano block decoding, native verification, HostState extraction, and commitment proof calculation.

The core does not import `ibc-go` or `cosmos-sdk` or register protobuf types. The state machine uses the common `cosmossdk.io/store` interface. Adapters supply a small context value and a `StateCodec` that reads and writes each version's registered protobuf `Any` values. They also translate IBC paths, proof values, error codes, and module APIs.

Commitment proofs normally contain 64 sparse-tree operations. A colliding position adds one initial operation with a `0x02` prefix followed by sorted pairs of 32-byte key and value hashes. Its suffix must be empty and its hash operation must be SHA-256. The verifier checks that all entries use the requested route and that the requested record matches the committed value. An absence proof must show that the full requested key hash is missing from the bucket. The bucket then replaces the leaf for the ordinary 64-step calculation. Empty and singleton commitments retain the old encoding.

Run `node tests/ibc-state-commitment/generate-collision-buckets.mjs --check` after building the transaction-builder runtime to check the shared Gateway, Go and Aiken collision vectors. Their peer key digests are explicitly synthetic. The requested key and all value, bucket and tree hashing use native SHA-256. The tests cover malformed buckets as well as insertion, replacement, deletion, occupied-position absence and collapse back to a singleton.

The existing adapter protobufs remain the wire contract. Run `node scripts/ci/generate-light-client-models.mjs` from the repository root after regenerating them. This generates the core data structs and explicit copying conversions. CI checks these outputs and limits handwritten adapter growth. New validation and transition rules belong in `state`, not in an adapter or the conversion generator.

Run `go test ./...` and `go vet ./...` in the core and both adapters. Core regressions cover native verification, immutable pages, receipt conflicts, expiry, recovery and session progress. Adapter tests cover actual IBC creation, signed admission and execution, proof paths, cleanup and authorized recovery. They reject every unsupported storage version. Full trusted checkpoint collections are preparation data only. They cannot be installed as public client or consensus records.

Pool identities, VRF bindings and registration ages come from the independent registry. The `v1.0.0` core verifies the bootstrap stake table and each subsequent epoch's table against a Mithril-certified distribution. An uploaded table that differs from the certified root is rejected. An existing client with retained uncertified stake needs matching certificates before it can serve proofs. A certificate that contradicts a previously accepted table freezes that client. [Upgrade and recovery rules](../../docs/probabilistic-light-client.md#mithril-certified-stake)

### Go module releases

All three Go modules are targeting `v1.0.0`. The planned Git tags are

```text
cosmos/cardano-probabilistic-light-client-core/v1.0.0
cosmos/cardano-probabilistic-light-client-v8/v1.0.0
cosmos/cardano-probabilistic-light-client-v10/v1.0.0
```

Until the tags are published, pin the adapter and core together as shown in the [ibc-go v8 instructions](../cardano-probabilistic-light-client-v8/README.md#test-v100) or [ibc-go v10 instructions](../cardano-probabilistic-light-client-v10/README.md#test-v100).

Changes confined to external tests or compatibility documentation do not require a new light client module release. When publishing, tag the core first. Set the core requirement in both adapters' `go.mod` files to `v1.0.0` before tagging either adapter. Verify each adapter from a separate Go module with `GOWORK=off` and only the adapter pinned. This checks the dependency that partners get when Go ignores the repository's local `replace`.

Hermes stages logical evidence from Gateway against pinned destination checkpoints. A completed observation produces an immutable receipt. Challenges submit two verified receipt references. They never reverify two full observations in one transaction. Snapshot-backed proofs reject discarded recovery generations immediately.

Staged activation emits `probabilistic_activation_result` with the session ID, sequence, receipt ID, anchor height and any published consensus height. Hermes binds this result to the submitted operation and the keeper's `update_client` event. Bootstrap steps, rootless activation, proposals, exact activation retries and Mithril certificate updates publish no consensus height. Their module events remain available without becoming synthetic consensus updates. The Hermes CI job runs signed v8 and v10 keeper transactions and passes their committed events through the production WebSocket collector before and after reconnecting.

The logical workload supports 5,376 stake rows, 128 headers and at most 97 full bodies. Each body is at most 96 KiB and each header-only witness is at most 1,100 bytes. Execution is split into bounded operations with a target of 900,000 signed bytes and 36 million gas per transaction. Public client records are at most 4 KiB and consensus records at most 1 KiB. Canonical stake segments prevent valid fragmentation from exhausting the session budget. Exact retries and rejected no-op transitions do not consume another submitter's progress.

Updates, proofs and recovery require Mithril-certified stake. An epoch stays pending until its certificate arrives.

Native cryptography, qualification and nonce regressions also use an independent batch oracle in test code. It has no client update, initialization, storage or recovery implementation. Production authentication runs only through bounded observations.

Mithril certificate acceptance starts at `mithril.VerifyCertificate` through `VerifyCertificates`. The caller authenticates the epoch, aggregate key and protocol parameters against the saved anchor. It checks the protocol message hash and canonical lottery parameter before calling `crypto.StmAggrSig.Verify`. `crypto/wire.go` decodes the aggregate key and signature with strict JSON and validates compressed BLS points. `crypto/stm.go` checks index bounds, uniqueness, quorum and lottery wins. `crypto/merkle_tree.go` checks signer membership against the anchored root. `crypto/multi_sig.go` performs the BLS signature check. Lottery checks run after membership and signature verification. Its `Signature.Aggregate` remains in the verifier because verification itself combines signatures and keys. `crypto/helpers.go` supplies the lottery arithmetic and shared BLS point conversions. The shared `mithril/internal/merkleindex` package supplies tree index arithmetic.

The only non-test caller of certificate generation is `mithril/mithriltest.Network`, used by its local aggregator command. It imports `mithril/mithriltest/signing` for `StmInitializer`, `StmSigner`, `StmClerk`, local registration, secret-key operations and Merkle proof construction. The registration trusts locally generated keys and does not implement production signer admission. The core and both adapters' production packages cannot import this support. CI checks that boundary and `go list -deps` can inspect the resulting package graph. This source separation does not measure binary size.

Unused binary encodings for secret keys, initializers, protocol parameters, STM signatures, registered parties and Merkle paths were removed after checking their callers. The unused proof-of-possession helpers, standalone core-verifier setup and verification, single-path tree construction and comparison helpers were also removed. Certificate decoding continues to use the existing strict JSON layout. Compressed keys and signatures and the big-endian key-and-stake Merkle leaf encoding remain shared with generation. The signed message is `message || Merkle root`. The leaf count is used only for membership verification. The pinned `mithril-stm` reference aggregates check this rule directly and reject a BLS message that includes the leaf count.

The [native Injective replay](../../tests/injective-probabilistic-lifecycle/README.md) exercises the sole supported format against the pinned application and captured resource limits. Historical inline-format measurements remain as evidence for removing that implementation. They are not supported execution profiles.

Commitment values use the shared `commitmentcodec` package. It preserves the
historical eight-field Tendermint client format and the release's nine-field
format. The v8 and v10 adapters supply their protobuf fields and use the
same decoding and comparison rules. See the
[commitment codec specification](../../docs/cardano-commitment-codec.md) before
changing a wire type.

Block updates authenticate the header and body commitment before decoding transactions.
Packet snapshot reads sort keys for deterministic gas charges. Coordinate activation with the host chain.

On an Apple M5, one 87.6 KB synthetic block allocated 50.8 MB during decoding. [Run the CBOR benchmark](../../scripts/benchmarks/cardano-cbor/run.py) to reproduce the measurements.

Mainnet block 12,069,665 contains 1,680 bytes of transaction witnesses and 106 bytes of auxiliary data. A [test-only block opening](selective_opening_test.go) replaces those fields with their hashes. It keeps the original header, every transaction body and the invalid transaction indices. This reduces the block from 7,687 to 5,970 bytes while preserving the [Cardano body commitment](https://github.com/IntersectMBO/cardano-ledger/blob/eeef6515f5d53177205b71ed14751046ab12377c/eras/alonzo/impl/src/Cardano/Ledger/Alonzo/BlockBody/Internal.hs#L207-L230). The verifier cannot check the encoding or availability of omitted fields. The experiment keeps the full block when a pool registration or retirement needs signatures or when the opening would be larger.

Run the [comparison](selective_opening_benchmark_test.go) from this module with Go 1.26.11. The tests report the selected sizes including fallbacks. The benchmark times decoding, commitment checks and pool certificate inspection for blocks that benefit. The full path checks the commitment again during pool extraction. The opening checks it once. Header cryptography, state updates and host gas are outside the measurement.

```sh
go test . -run '^Test(SelectiveBlockOpening|BlockOpening)' -count=1 -v
go test . -run '^$' -bench '^BenchmarkSelectiveBlockOpening$' -benchmem -benchtime=300ms -count=5 -cpu=1
```

Decoding prepays gas at rates calibrated on 49 local cases. [Reproduce the measurements](../../scripts/benchmarks/cardano-cbor-gas/run.py) and validate the rates on partner hardware before activation.

Earlier Go verifiers carried each signer's index into the next signer's BLS weight. The verifier now hashes the ordered signatures and the current signer's index as `mithril-stm` 0.12.0 does. Chains running the earlier verifier should activate this change at the same height across validators.

Mithril verifies signer membership and the aggregate BLS signature before evaluating lottery wins. Coordinate activation with the host chain.

Mithril charges the host gas meter for [verification work](mithril/crypto/gas.go) and reuses results within one message execution. Standalone certificate verification defaults to 36 million gas per call. With mainnet parameters a valid 250-signer fixture used 23,262,241 core gas and a valid 504-signer fixture used 38,843,017. Both fit the 880,000-byte update limit. See the [certificate workload measurements](../../tests/injective-probabilistic-lifecycle/README.md#mithril-certificate-workloads) for host charges and the conservative upper bound. [Partner gas guidance](../../docs/probabilistic-light-client.md#mithril-verification-gas) covers certificate updates and bootstrap completion.

Run `go test ./mithril/... -run '^$' -bench 'Mithril|LotteryCost' -benchmem` from this module to measure verification time and gas. One pass over each of the three mainnet fixtures cost 11.19 to 11.73 million gas. For comparison with the SDK's default signature prices, run `go test . -run '^$' -bench MithrilGasReference -benchmem` from the v8 adapter.
