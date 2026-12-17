A user can fund a transfer on Conway and still need to cancel it after a hard fork. This rehearsal for [#1293](https://github.com/cardano-foundation/cardano-ibc-incubator/issues/1293) checks whether the original script can spend that output on Dijkstra and whether the Go light client can read the blocks on both sides.

The default Go client stops at the first Dijkstra block. The [rehearsal runner](dijkstra.py) uses a Go overlay to add the [candidate reader](dijkstra/dijkstra_block.go) and route blocks through it in a temporary build. The module files stay unchanged. Replay the last Conway block and its Dijkstra successor from [the original run](evidence/continuous.json) with that reader.

```sh
python3 tests/cardano-hard-fork/dijkstra.py run -mod=readonly ../../tests/cardano-hard-fork/observe.go -replay
```

The producer advertised protocol 12 in both headers even though the ledger changed from 11 to 12. The [upgrade invariants](../../docs/INVARIANTS.md#compatible-host-upgrades-and-cardano-hard-forks) therefore require independent evidence for which commitment applies. The [ArbitraryEra rehearsal](arbitrary-era/README.md) tests a further change using a fictional era.

The headers commit to their bodies differently. Conway hashes four component digests. Dijkstra hashes the encoded body directly. The rehearsal keeps the existing Conway opening and sends Dijkstra as `[2, header, body]` with the exact original body bytes. There is no saving on witnesses or metadata for Dijkstra. These tests check rejection by the default client and acceptance by the rehearsal binary.

```sh
(cd cosmos/cardano-probabilistic-light-client-core && go test -mod=readonly ../../tests/cardano-hard-fork/observe.go ../../tests/cardano-hard-fork/observe_test.go)
python3 tests/cardano-hard-fork/dijkstra.py test -mod=readonly ../../tests/cardano-hard-fork/observe.go ../../tests/cardano-hard-fork/dijkstra_test.go
python3 -B -m unittest discover -s tests/cardano-hard-fork
```

A node upgrade can change the advertised version while the ledger stays on Conway. [`cardano-node` `11.2.1`](https://github.com/IntersectMBO/cardano-node/releases/tag/11.2.1) changed it from `11.1` to `11.3`. The [node upgrade capture](evidence/node-upgrade.json) contains the last signed block from `11.2.0` and its successor from `11.2.1`. The Go replay above checks both against the original producer keys and epoch nonce.

To repeat the swap, put `cardano-cli` and `cardano-testnet` from the `11.2.1` release on `PATH`. Pass both node binaries and a new output directory. For another pair of releases, set `--old-version` and `--new-version` to the expected values in their headers.

```sh
python3 -B tests/cardano-hard-fork/node_upgrade.py /tmp/ibc-node-upgrade \
  --before /path/to/11.2.0/bin/cardano-node \
  --after /path/to/11.2.1/bin/cardano-node
```

The runner disables experimental hard forks because both binaries would otherwise advertise `12.0`. It restarts the producer with the same database, configuration and keys. It checks the full chain in one epoch and writes `blocks.jsonl` and `node-upgrade.json`.

One producer cannot satisfy the light client's settlement rules. A [separate test](go/core/state/node_upgrade_test.go) uses the default verifier and signed blocks from multiple test pools to advance an existing checkpoint through the same version change. It compares the stored client after one update and two updates. It also checks that changing the version after signing leaves the checkpoint unchanged.

```sh
python3 scripts/test-light-client.py --rehearsal core -mod=readonly -run '^TestNodeUpgrade' -count=1 ./state
```

To run the Conway to Dijkstra hard fork, put `cardano-node`, `cardano-testnet` and `cardano-cli` from the [11.2.1 release](https://github.com/IntersectMBO/cardano-node/releases/tag/11.2.1) on `PATH`. The run also uses Python 3, Go, Deno 2 and Aiken 1.1.24. Give each invocation a new output directory.

```sh
(cd cardano/onchain && aiken build --deny --trace-level silent)
python3 tests/cardano-hard-fork/rehearse.py /tmp/ibc-continuous
python3 tests/cardano-hard-fork/rehearse.py /tmp/ibc-restart --restart
```

The runner creates one local block producer and fresh keys. It uses the offchain packet fixture and `buildTransferIntent` to construct a 2 ADA request with a 3 ADA reserve. It uses `cardano-cli` to fund the request and publish the compiled guard as a reference script. Three DReps and the pool vote for protocol 12. The runner checks the ledger version and the two unspent outputs before cancelling. With `--restart` it first restarts the Cardano node on the same database.

Each run writes the raw ChainSync blocks to `blocks.jsonl` and the outcome to `report.json`. The original [continuous](evidence/continuous.json) and [restart](evidence/restart.json) runs first failed at the Dijkstra boundary. The new [continuous](evidence/dijkstra-continuous.json) and [restart](evidence/dijkstra-restart.json) reports include the producer's public key hashes and epoch nonces. Both runs returned the original amount minus the fee.

The live observer checks every Praos header against the sole producer's keys and the epoch nonce reported by the node. It verifies each opening against the signed header and compares transaction IDs, validity flags and pool events with the complete block. Any rejection makes the runner exit with status `1` after saving the report. The original two-block replay has no nonce data and checks only the block format, commitment and linkage.

The rehearsal covers only the Praos blocks produced in these runs. A block with sub-transactions, a Leios header extension or a certificate in either body field stops verification. Sub-transactions have their own output references and certificate witnesses. They need separate handling before the client can follow their effects. A separate test signs blocks with several test pools. It checks that processing the fork in a single update reaches the same checkpoint as two updates using openings.

```sh
python3 tests/cardano-hard-fork/dijkstra.py test -mod=readonly -run Dijkstra . ./state
```

The channel is a fixture. No packet crossed chains. Trusted client updates, the Gateway, Hermes, acknowledgements and timeout refunds still need a live channel. [Peras activation](https://cardano.org/roadmap/) is a separate transition.
