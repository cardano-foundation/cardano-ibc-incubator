# Mithril verification gas

The verifier charges work before parsing, point decoding, aggregate verification, Merkle hashing and lottery arithmetic. The transaction gas meter remains authoritative. An additional 36 million gas budget bounds Mithril work within one message execution. Exhaustion stops work immediately. Host out-of-gas panics retain their original type so the SDK can recover and discard the transaction cache.

| Work | Gas |
| --- | ---: |
| Certificate setup | 200,000 |
| Certificate byte | 1 |
| Signature or verification-key point decode | 25,000 |
| Aggregate verification setup | 50,000 |
| Aggregate signer | 10,000 |
| Merkle hash | 100 |
| Lottery index visit | 50 |
| Lottery setup | 1,500 |
| Taylor iteration | 32 × W² |
| Verification cache lookup | 5,000 plus 1 per input byte |

For each Taylor iteration, W is the largest numerator or denominator bit length among the current arithmetic operands, rounded up to 64-bit words. The charge uses integer arithmetic and does not depend on CPU architecture, elapsed time or a warmed process cache. Both the uniqueness pass and the lottery pass charge index visits.

The SDK calls verification, misbehaviour detection and state application for the same message. The adapters reuse only the successful cryptographic result inside that execution. The key covers the full certificate bytes and trusted anchor. The cache is scoped to the message, SDK gas meter, module store branch and execution mode. It is not serialized or written to chain state. State-dependent checks still run normally. Simulation, CheckTx, ReCheckTx and committed execution each authenticate independently. State application releases the cache.

The rates come from [local calibration in PR #1214](https://github.com/cardano-foundation/cardano-ibc-incubator/pull/1214). They are candidate consensus parameters measured on an Apple M5. Partner-binary measurements on validator hardware are still required before production activation. Every validator must adopt the same rates through a coordinated binary upgrade.

The regression fixture is the public mainnet epoch 671 certificate. With these rates, the previous repeated-verification path used 36,545,569 gas in SDK simulation. The new path uses 13,475,568 gas in simulation and committed execution, 13,344,426 in CheckTx and 13,215,491 in ReCheckTx. These are whole-transaction SDK measurements, not a flat certificate fee or a guarantee for other certificates. The test also submits a 3 million gas transaction and checks that out-of-gas rejection preserves client state.

Run `go test . -run TestMithrilGasAcrossSDKExecutionPaths -v` from the v8 adapter to reproduce the SDK measurements. Certificate provenance and uncompressed SHA-256 are recorded in `../testdata/mithril/metering-sources.json`.

Hermes must simulate certificate updates successfully and apply its configured gas multiplier. It submits certificates in order as separate transactions and stops if a commit fails or its outcome is unknown. The next refresh reads the destination anchor before retrying. This prevents a large catch-up batch from exceeding the bounded verification budget.
