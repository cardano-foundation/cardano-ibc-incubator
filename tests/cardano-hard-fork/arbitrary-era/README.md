This Cosmos rehearsal starts with two transfers in flight at Dijkstra block 97. A governance upgrade enables a test reader for a fictional era called `ArbitraryEra`. A test signer supplies the roots for block 98 in place of Praos and settlement evidence. The test uses the normal checkpoint activation code to advance the original client. It then delivers a packet using the proof from block 97 and processes an acknowledgement from block 98 exactly once. The Go test overlay adds the reader and synthetic observation to this test only. Both stay outside the client modules.

```sh
(cd cosmos/cardano-probabilistic-light-client-v8 && go test -mod=readonly -overlay=../../tests/cardano-hard-fork/arbitrary-era/overlay.json -run TestArbitraryEraInFlight -v .)
```
