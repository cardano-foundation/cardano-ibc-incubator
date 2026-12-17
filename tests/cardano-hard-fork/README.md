A user can fund a transfer on Conway and still need to cancel it after a hard fork. This rehearsal for [#1293](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/1293) checks whether the original script can spend that output on Dijkstra and whether the Go light client can read the blocks on both sides.

To reproduce the decoder failure from the repository root with just Go, run the following command. `boundary.hex` contains the last Conway block and the first Dijkstra block from the [continuous run](evidence/continuous.json). The replay checks their parent link. It builds and decodes the block opening sent in a client update before checking the raw block. Opening construction currently stops at Dijkstra block 97.

```sh
(cd cosmos/cardano-probabilistic-light-client-core && go run -mod=readonly ../../tests/cardano-hard-fork/observe.go -replay)
```

The producer advertised protocol 12 in both headers even though the ledger changed from 11 to 12. The [upgrade invariants](../../docs/INVARIANTS.md#compatible-host-upgrades-and-cardano-hard-forks) therefore require independent evidence for which commitment applies. The [ArbitraryEra rehearsal](arbitrary-era/README.md) tests a further change using a fictional era.

The headers commit to their bodies differently. Conway hashes four component digests. Dijkstra hashes the encoded body directly. Replacing the witness sets or metadata with a digest would change that input. This check reconstructs both commitments from the captured bytes independently of the IBC decoder.

```sh
(cd cosmos/cardano-probabilistic-light-client-core && go test -mod=readonly ../../tests/cardano-hard-fork/observe.go ../../tests/cardano-hard-fork/observe_test.go)
python3 -B -m unittest discover -s tests/cardano-hard-fork
```

To run a fresh chain, put `cardano-node`, `cardano-testnet` and `cardano-cli` from the [11.2.1 release](https://github.com/IntersectMBO/cardano-node/releases/tag/11.2.1) on `PATH`. The run also uses Python 3, Go, Deno 2 and Aiken 1.1.24. Give each invocation a new output directory.

```sh
(cd cardano/onchain && aiken build --deny --trace-level silent)
python3 tests/cardano-hard-fork/rehearse.py /tmp/ibc-continuous
python3 tests/cardano-hard-fork/rehearse.py /tmp/ibc-restart --restart
```

The runner creates one local block producer and fresh keys. It uses the offchain packet fixture and `buildTransferIntent` to construct a 2 ADA request with a 3 ADA reserve. It uses `cardano-cli` to fund the request and publish the compiled guard as a reference script. Three DReps and the pool vote for protocol 12. The runner checks the ledger version and the two unspent outputs before cancelling. With `--restart` it first restarts the Cardano node on the same database.

Each run writes the raw ChainSync blocks to `blocks.jsonl` and the outcome to `report.json`. The observer decodes each block using the era supplied by the node. It compares the opening’s block hash, height, transaction IDs and validity flags with ChainSync. It also checks the raw envelope, body commitment and ledger decoder. A rejected block makes the command exit with status `1` after saving the report. The [restart run](evidence/restart.json) and the continuous run both returned the original amount minus the fee. Both failed in `DecodeBlockEnvelope` on the first Dijkstra block. Conway has five outer fields. Dijkstra has a header and a single body.

The channel is a fixture. No packet crossed chains. This exercises cancellation before send and block decoding. Trusted client updates, the Gateway, Hermes, acknowledgements and timeout refunds still need a live channel. [Peras activation](https://cardano.org/roadmap/) is a separate transition.
