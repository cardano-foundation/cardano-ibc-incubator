# External Cosmos host tests

Run `python3 tests/light-client-partner/run.py v8` or use `v10` with the Go version in the core module. The runner builds external Cosmos test applications from the adapter README pins, the checked-out commit and the previous version `2` revision. A temporary Go module proxy lets CI test commits from forks. Commit local module changes before running the test or pass `--revision` to test a published candidate.

The documented and candidate binaries each install a fresh version `3` client on an existing chain and restart. The candidate also reopens the documented binary's version `3` database. Each restart checks the client ID, client and consensus states and both store roots before submitting a mainnet Mithril certificate.

A separate run installs a version `2` client using `440b0dcf18cc`. The candidate must load the stored client and reject it in `ClientState.Validate()`. The original binary then reopens the same database and advances the client. Moving to version `3` requires a [fresh client and route](../../cosmos/cardano-probabilistic-light-client-core/README.md#upgrade-an-existing-client).

Both adapters compile with cgo disabled before the runner applies the Cosmos SDK's GoLevelDB override. The test applications need that override to reopen empty IAVL stores even when the Cardano module is absent.
