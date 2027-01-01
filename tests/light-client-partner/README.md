# External Cosmos host tests

Run `python3 tests/light-client-partner/run.py v8` or use `v10` with the Go version in the core module. The runner builds external Cosmos test applications from the adapter README pins, the checked-out commit and the previous version `2` revision. A temporary Go module proxy lets CI test commits from forks. Commit local module changes before running the test or pass `--revision` to test a published candidate.

The documented and candidate binaries each install a fresh version `3` client on an existing chain and restart. The candidate also reopens the documented binary's version `3` database. Each restart checks the client ID, client and consensus states and both store roots before submitting a mainnet Mithril certificate.

The [upgrade rehearsal](host_test.go.tmpl) installs a version `2` client with `440b0dcf18cc`. The candidate rejects that client before migration and the old binary can still reopen it. A second run calls `RunMigrations` on the stored version map. It checks the client ID, open connection, channel and pending packet commitment before and after restart. It then advances the migrated client with a Mithril certificate. A second client stops after its first version `2` import. After migration and restart the test checks each remaining commitment and finishes that client with the original imports.

The v8 rehearsal also starts with Injective’s `v0.1.9-inj.1` adapter and `v0.1.7-inj` core. These older modules require cgo. Both current adapters build with cgo disabled. The tests use the upstream SDK test app with a GoLevelDB override for reopening empty IAVL stores. The route is seeded through IBC keepers. Rehearse the [actual host upgrade](../../cosmos/cardano-probabilistic-light-client-core/README.md#upgrade-an-existing-client) on a copy of the chain database before deployment.

Run `python3 scripts/test-light-client.py --migration core -run '^TestMigrate' ./state` for the rollback, bootstrap, recovery, receipt and epoch tests. The first credit update uses version `2` pages with 5,376 rows and measures SDK store gas only.
