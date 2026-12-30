# Five-pool Caribic capture

`caribic.json.gz` contains public chain data from a private copy of a [mature Caribic network](../../../../docs/channel-upgrades.md#reusing-a-mature-cardano-network). The five genesis pools ran `cardano-node` 11.1.3 with Conway protocol 11. The local Mithril aggregator was 0.9.22 with two 1.1.9 signers. The fixture retains their certificates and the original block CBOR. No signer or node needs to run in CI.

The capture starts at block 6,526 in epoch 46. A 10,000 ADA delegation to pool five was already on the ledger. Block 6,637 redelegated it to pool two. The first change reached active stake in epoch 48 and the second in 49. Pool five issued a new operational certificate before its first block in epoch 47. Pool four changed its KES key during epoch 48.

The network used one-second slots, 432,000 slots per epoch, `k = 2160` and `f = 1/20`. To cover several epochs locally we advanced only the disposable producer clocks. We used `cardano-cli query leadership-schedule` to land near eligible slots and waited for all five producers to agree on the new tip between jumps. This deliberately samples sparse production. Block density, producer frequencies and wall time cannot estimate mainnet latency.

We recorded the initial checkpoint and 78 more through block 6,808. Settlement took between 24 and 37 descendant headers to cover all five producers. The last 24 blocks through 6,832 supply only settlement headers.

At each sample we read the tip before and after `query protocol-state`, `query pool-state` and `query stake-snapshot`. We kept matching tips with the same protocol-state slot and checked the hash against the final chain from node-to-client ChainSync. We counted production by issuer from that chain. The six counts per pool start with the current epoch and go backwards. All five VRF key hashes matched genesis throughout.

The replay uses a 172,800-slot window for the candidate nonce in Conway. With a 129,600-slot window the first mismatch with the node appears at block 6,616. The client still updates the candidate there after the node has stopped.

The test pins the epoch 44 certificate to obtain the trusted key for 45. The contract verifies certificates 45 through 48 against the node's active stake for epochs 46 through 49. The initial bridge outputs and policy IDs are test values. The Cosmos keeper replays the capture offline with the host clock following the required descendant headers.

## Transfer across a contract migration

`inflight.json.gz` comes from a separate run on a copy of the five-pool network. The test seeded the open channel and its supporting references with local test policies. The compiled Cardano validators issued 16 lanes and registered `transfer/channel-0/stake`. The Wasm client started at block 6,538 in epoch 46 with those output references and a Mithril certificate.

The ibc-go app sent two packets on `transfer/channel-7` and migrated `08-wasm-0` at Cosmos height 5. We queried the first commitment at that height and supplied the app hash as a trusted Cosmos checkpoint at proof height `1-6`. Cardano recorded it at block 6,545. The receive in block 6,548 used that reference and the IAVL and multistore proofs to mint 1,000 vouchers on `transfer/channel-0` in epoch 47. We checked the recipient balance against the node. The second packet was deliberately withheld.

The same Cosmos app settled block 6,549 with 24 descendants from five pools. It accepted the first acknowledgement and refunded the second packet against an empty receipt lane. CI repeats the signed Cosmos transactions and replays the recorded Cardano blocks. A fresh app can have a different validator and app hash. The test matches the exact packet commitment against the original proof and checks that the receive referenced the corresponding on-chain checkpoint.
