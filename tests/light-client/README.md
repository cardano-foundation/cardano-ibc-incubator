# Testing the Go light client

Run `go test ./...` from each of the core, v8 and v10 modules to check the verifier and SDK adapters. Keep the three modules next to each other. Both adapters use the local core during development. These tests include the signed histories needed for settlement and recovery.

Shared proof tests use the same [commitment vectors](../ibc-state-commitment/) as Gateway and Aiken. Run them with the module tests from the repository root.

```sh
python3 scripts/test-light-client.py core ./...
python3 scripts/test-light-client.py v8 ./...
python3 scripts/test-light-client.py v10 ./...
```

The runner adds the external Go tests to their packages with `go test -overlay`. This lets them call private functions without adding them to the public API. CI runs the same commands.

Keep self-contained regression cases in the module that verifies them. Put cross-language proof tests under `tests/ibc-state-commitment/go/<module>` and [benchmarks](../../scripts/benchmarks/light-client/) under `scripts/benchmarks/light-client/<module>`. Each directory mirrors the package paths in its module. The [shared fixtures](fixtures/) include Gateway's encoded headers and historical watcher and challenge samples.

## Replacing an unfinished client

With the Gateway dependencies installed, run the following from the repository root. The Gateway test deletes its temporary cache and simulates a pruned ledger point. Each SDK adapter replays the first import and the replacement plan, then checks proofs before and after cleanup.

```sh
export CLIENT_REPLACEMENT_FIXTURE="$(mktemp)"
npm --prefix cardano/gateway test -- --runTestsByPath src/query/test/client-initialization.spec.ts -t 'losing the Gateway volume'
for adapter in v8 v10
do
  GOWORK=off python3 scripts/test-light-client.py --initialization "$adapter" . -run '^TestGatewayClientReplacement$' -count=1
done
rm "$CLIENT_REPLACEMENT_FIXTURE"
```
