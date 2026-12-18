# External Cosmos host tests

Run `python3 tests/light-client-partner/run.py v8` or use `v10` with the Go version in the core module. The runner builds one Cosmos test application from the adapter README pins and another from the checked-out commit. A temporary Go module proxy lets CI test commits from forks. Commit local module changes before running the test or pass `--revision` to test a published candidate.

Each binary installs the client on an existing chain and restarts. The upgrade test also starts the candidate on the database created by the documented version. It checks the client ID, client state, consensus state and shared snapshots before submitting a mainnet Mithril certificate.

Both adapters compile with cgo disabled before the runner applies the Cosmos SDK's GoLevelDB override. The test applications need that override to reopen empty IAVL stores even when the Cardano module is absent.
