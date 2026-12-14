The live rehearsal rebuilds the pinned native Injective application with the current Cardano module. A small integration driver calls the pinned Hermes library's production chain endpoints, simulation, signing, broadcast, polling event collector and client watcher. It does not run the release CLI's supervisor. Transactions go through CometBFT RPC. Gateway's real `QueryService` builds initialization messages and observation headers behind a local gRPC server. The server replaces the external Cardano history, block-body and node-context providers with signed fixtures. It uses a local Mithril test network.

Unlike the socket ABCI replay, this application has an unmodified CometBFT clock. The [local parameter profile](readiness-profile.json) uses captured Injective gas and transaction limits and a 48-hour source trust period. The synthetic Cardano network has one-second slots, 20,000-slot epochs and an active-slot coefficient of `1/2`. Its thirteen-row stake tables keep the integration run manageable. Forty retained counters from retired pools and later operational-certificate renewals make recovery require more than one committed continuation. These source parameters are test inputs and are not approved production parameters.

The run starts without Cardano clients in genesis. Hermes creates a certified client and resumes its import after a node restart. It activates a proof root, maintains an idle checkpoint and ingests a certificate for the next epoch. It receives packets and exports and imports the current snapshot format while preserving consensus metadata. A later uncertified proposal remains pending. The watcher must reconstruct historical destination context, request an independently built alternative from its witness Gateway and sign a challenge that commits a freeze. Frozen proofs and unauthorized recovery must fail. Governance then authorizes recovery. A committed continuation must survive restart before recovery completes. Discarded-generation proofs must fail. Further certificates, updates and packets must work after another restart.

Prepare and run from a fresh directory shared with Docker. Docker, Go, Rust and Node must be available. The script builds missing native dependency images, installs the pinned JavaScript dependencies and builds the Gateway preparer and Hermes driver. `READINESS_CARGO_TARGET_DIR` can reuse an existing Cargo cache.

```sh
READINESS_CARGO_TARGET_DIR="$HOME/cardano-hermes-build" \
  bash tests/injective-probabilistic-lifecycle/prepare_readiness.sh \
  "$HOME/injective-live-readiness"
```

The output keeps the exact native export, committed transactions, source fixtures, Gateway requests and Hermes events. `run_readiness.py --resume` accepts the same image and helper arguments to continue an interrupted run. It reads committed state and retained stage results. A successful local rehearsal records `live_rehearsal_complete`. It leaves `production_gate_closed` false. In Cardano light client `v1.0.0` an uncertified epoch stays pending until its certificate arrives. This local rehearsal does not exercise admission of the source transactions on a real Cardano ledger or an upgrade between Injective application binaries. Deployment certification still needs the actual release candidate and approved parameters with the real source services and production Mithril anchor.

The [retained run from 16 October 2026](evidence/live-readiness-20261016/results.json) exercised the earlier challenge-window policy. It completed 504 successful committed transactions and one expected unauthorized recovery rejection. The watcher froze the client with 21,542 seconds left on the proposal deadline. Recovery committed checks for 32 of 51 counters before restart and then finished. The largest signed transaction was 6,423 bytes. Peak execution was 4,253,457 gas and the largest successful gas allowance was 7,647,204. These are measurements of this fixture rather than maximum supported workload certification. Compressed transaction records, source data, events and recovery continuations accompany the report.

Build the Linux rehearsal binaries from the repository root. Set `LD_LIBRARY_PATH` to the exported `lib` directory when running them.

```sh
docker buildx build -f tests/injective-probabilistic-lifecycle/devnet-upgrade/Dockerfile \
  --output type=local,dest=upgrade-binaries .
export LD_LIBRARY_PATH="$PWD/upgrade-binaries/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
```

Use a separate disposable validator home for each plan. For `cardano-rehearsal-install`, start with `old-install/injectived`, the unpatched Injective binary. For `cardano-rehearsal-upgrade`, use `old-populated/injectived` with an open transfer channel backed by a Cardano client. Send a transfer and leave its commitment pending. Pass the upgrade proposal on each validator and stop it before the scheduled height.

Run the [upgrade runner](rehearse_host_upgrade.py) with the matching old binary and the common `candidate/injectived`. Use `--scenario empty` for first install or `--scenario populated` with the client, channel and sequence of the pending transfer. The runner starts both binaries on the same home. It checks the store directly and records the last committed block before the upgrade. Run `python3 rehearse_host_upgrade.py --help` for arguments.

For the populated scenario, pause relaying and client updates while the host changes binaries. The runner pins queries to a height on the old binary. It repeats them at the upgrade height and again after the candidate commits another block. It compares the active client's state, consensus state at the latest IBC proof height, route, packet commitment and next send sequence. The latest checkpoint can be newer than the proof height. This check assumes the proposal leaves the public state format unchanged.

The [upgrade invariants](../../docs/INVARIANTS.md#compatible-host-upgrades-and-cardano-hard-forks) also cover settlement. Run the local vote and transfer test from the repository root. It uses ibc-go's test application and simulated Cardano proofs.

```sh
(cd cosmos/cardano-probabilistic-light-client-v8 && go test -mod=readonly -run '^TestHostSoftwareUpgradeInFlight$' -count=1 .)
python3 -B -m unittest discover -s tests/injective-probabilistic-lifecycle
```

The retained binary runs predate the client and consensus state comparisons. In those runs both validators applied their plan at height 40 and committed height 41. The first added the Cardano store. The populated validator preserved transfer packet 1 on `channel-0` through `08-cardano-probabilistic-0`. [First-install result](evidence/devnet-upgrade/first-install.json) and [populated result](evidence/devnet-upgrade/populated.json).
