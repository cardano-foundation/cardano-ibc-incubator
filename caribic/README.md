# Caribic

The [local network limits](#local-network-limits) come from dated public network snapshots.

`caribic` is a local CLI used to bootstrap, run, and validate the Cardano <-> IBC bridge demo environment in this repo. For those familiar with Hermes, caribic cli also wraps that interface with equivalent commands that allow manual interaction with the relayer. The expected workflow is that keys would be addded to hermes via caribic, i.e, either you can enter via I/O when prompted, or refer to a mnemonic file as prompted, but there is no need to manually configure hermes. 

> [!NOTE]
> `caribic start network` also starts a Mithril aggregator and two Mithril signers for the local network. A new network's clock is fast-forwarded through its first five epochs, so Mithril has certified the stake a client bootstraps from when startup returns. Public networks use the public Mithril aggregators and run no Mithril containers.

## Build and run

From `cardano-ibc-incubator/caribic`:

```bash
cargo install --path .
```
## Commands overview

### Local Cardano network

`caribic start` uses Yaci DevKit to seed five producers in genesis. Docker Compose and Python 3.9+ are required.
Epochs retain 5,000 one-second slots (83 minutes 20 seconds). Seeding the pools avoids waiting for registration to activate.
Fresh network startup took about 2½ minutes with cached images on a 3-CPU, 4-GiB Docker VM. Image downloads and bridge deployment add time.

DevKit supplies the genesis templates and key-generation scripts. As Cardano versions change we can adopt upstream provisioning fixes instead of maintaining those pieces ourselves. Caribic adds the five-producer configuration and handles funding and bridge connections.

To migrate or reset, run `caribic stop` followed by `caribic start --clean`. Recreate IBC routes and reset the paired Cosmos fixture with `--chain-flag stateful=false`. `caribic stop network` retains the chain.

Use `caribic devkit status` to inspect the network and `caribic devkit test` to check payments and block proofs. The diagnostic requires Node 22+.
Set port overrides in `chains/cardano/devkit/.env` using [`.env.example`](../chains/cardano/devkit/.env.example). Exported endpoints and reports live in `.caribic/devkit/`.

Local pairing currently supports Cosmos `v8-classic`. Other profiles need clock integration. Full IBC round-trip validation is still pending.

### Local network limits

Caribic pins local capacity to public network snapshots. Generate fresh chain state when changing profiles. Reusing a genesis can retain old limits. The [Cardano profile](../chains/cardano/config/protocol-parameters.json) uses protocol 11 with a 16,384-byte transaction limit, 16,500,000 memory units and 10 billion steps. Builders still need the active network parameters on public chains.

The August 2026 Injective snapshot allows 150 million gas per block and 75 million per transaction. Hermes uses the lower limit. The classic Cosmos profiles run a single `simd` validator even though the configured maximum is 45. The cheqd profile allows 125 validators and 30 million gas per block. Hermes caps transactions at one million bytes for these profiles.

### Hermes signing

`caribic start` generates the [Hermes configuration](config/hermes-config.example.toml). **Check the derived address before funding it.** Hermes uses SLIP-0010 Ed25519. A CIP-1852 wallet can derive a different address from the same mnemonic.

Use absolute paths. Obtain the deployment manifest independently of the Gateway. Pin it with `bridge_manifest_path` and refresh the managed snapshot after activation with `caribic stop relayer` and `caribic start relayer` for the selected network. Hermes checks the Gateway’s proposed transaction against the manifest and resolves inputs through `signing_utxo_kupo_url`. It evaluates script transactions and submits signed transactions through `signing_ogmios_url`. Set `max_wallet_lovelace_top_up` to bound the wallet’s additional contribution. Use [TLS for remote Gateways](../cardano/gateway/README.md#securing-the-hermes-grpc-connection).

Enable `mode.packets.enabled` and check the Cardano `packet_filter`. The default `packet_executor_concurrency = 4` permits four channels to progress independently. Each channel has at most one batch in flight with up to two sends. Higher concurrency needs separate fee and collateral inputs. Hermes reconciles uncertain submissions before retrying. It never sponsors voucher registration.

### `caribic check`

Verifies Docker, Docker Compose, Python, Aiken, Deno, Go, and the native Hermes build toolchain on Linux. It does not currently probe Node.js or Rust/Cargo.

### `caribic install`

Installs missing prerequisites on macOS and Ubuntu Linux.

```bash
caribic install
```

### `caribic start [target]`

Starts services. Run `caribic --help` to see an actively maintained exhaustive list of targets and commands.

- **Targets**: `all`, `network`, `bridge`, `gateway`, `dapp`, `relayer`

With no target, `caribic start` behaves like `caribic start all`: it starts the
network and bridge stack (including Gateway and Hermes), then starts the IBC
Transfer dApp after those dependencies are ready. Local DevKit startup currently skips the dapp.

Examples:

```bash
caribic start
caribic start --clean
caribic start bridge
caribic start dapp
caribic chain start --chain injective --network local
caribic chain start --chain injective --network testnet
caribic chain start --chain cosmos --network v8-classic
caribic chain start --chain cosmos --network v10-classic
caribic chain start --chain cosmos --network v10-v2
```

Public-testnet Yaci checkpoint note:
- `caribic start --network preprod` and `caribic start --network preview` require Yaci to start from an explicit recent checkpoint, not genesis.
- Before generating it, copy `cardano/gateway/.env.example` to `cardano/gateway/.env` and configure an external raw relay plus Kupo and Ogmios for the selected network. The official raw relay is `preprod-node.play.dev.cardano.org:3001` for Preprod or `preview-node.play.dev.cardano.org:3001` for Preview; use matching-network Kupo/Ogmios endpoints.
- Generate and persist a checkpoint before deploying bridge contracts. The command reads the network security parameter `k` from Blockfrost genesis and picks a block `k + 1` blocks below the tip. This is a bootstrap policy. Review it after changes to consensus or settlement. Pass `--depth` to go further back.

```bash
caribic yaci-checkpoint --network preprod --write-env
caribic start network --network preprod
# Replace preprod with preview for Cardano Preview.
```

- This writes the selected network marker plus `YACI_SYNC_START_SLOT`, `YACI_SYNC_START_BLOCKHASH`, and `YACI_SYNC_START_BLOCK_NO` into `cardano/gateway/.env`; Caribic generates the runtime env when that network starts. Resolve these once; do not keep them as a moving "relative to now" value or reuse them for the other public testnet.

Injective startup note:
- `caribic chain start --chain injective --network local` starts a local single-node Injective devnet.
- `caribic chain start --chain injective --network testnet` starts a local `injectived` process bootstrapped from a public Injective testnet snapshot.
- `caribic chain start --chain injective --network mainnet` is intentionally not implemented yet.
- If `injectived` is missing, caribic prompts to install it from source (`InjectiveFoundation/injective-core`) and runs `make install`.

Cosmos compatibility-profile note:

- `v8-classic` and `v10-classic` are pinned local simd chains supported by direct Cardano route setup and the token-transfer compatibility demo.
- `v10-v2` is selectable and runnable, but Cardano/Hermes IBC v2 route and transfer testing is intentionally deferred.
- A start recreates deterministic genesis by default; pass `--chain-flag stateful=true` to retain `~/.caribic/cosmos-profiles/<profile>`.
- Full profile metadata and endpoints are documented in [`chains/cosmos/README.md`](../chains/cosmos/README.md).

Hermes config note:
- Hermes reads `~/.hermes/config.toml` when the process starts. Editing that file while Hermes is already running does not apply live.
- If you change Hermes config manually, restart Hermes (`caribic stop relayer` then `caribic start relayer`).
- Starting the relayer for either Cardano preprod or preview adds `injective-888`; Hermes refuses to start a public Cardano route if that counterparty block is missing.

### `caribic stop [target]`

Stops services. With no target, it behaves like `all`.

- **Targets**: `all`, `network`, `bridge`, `dapp`, `demo`, `gateway`, `relayer`

Examples:

```bash
caribic stop
caribic stop bridge
caribic stop dapp
caribic chain stop --chain injective --network local
caribic chain stop --chain injective --network testnet
caribic chain stop --chain cosmos --network v8-classic
```

### `caribic chain <start|stop|health> --chain <id>`

Manages optional chains through the adapter registry. This is the canonical interface for non-core chains such as the pinned Cosmos compatibility profiles, cheqd, and Injective.

```bash
caribic chain start --chain injective --network testnet --chain-flag stateful=false
caribic chain start --chain cosmos --network v10-classic
caribic chain health --chain cosmos --network v10-v2
caribic chain health --chain cheqd --network testnet
caribic chain stop --chain injective --network local
```

### `caribic health-check [--service <name>]`

Checks whether key services appear to be up (gateway, cardano, postgres, Yaci, Kupo, Ogmios, Hermes, cheqd, and Injective). `caribic devkit test` checks the local Mithril aggregator and signers. Use this before running tests if you are unsure about your current state.

```bash
caribic health-check
caribic health-check --service gateway
```

### `caribic audit`

Runs three checks and reports a single pass or fail summary:
- `npm audit` in `cardano/gateway`
- `cargo audit` in `caribic`
- `aiken check` in `cardano/onchain`

### `caribic keys <add|list|delete>`

Convenience wrapper around Hermes keyring operations.

```bash
caribic keys list
caribic keys add --chain v8-classic-1 --mnemonic-file ./my-mnemonic.txt --overwrite
caribic keys add --chain injective-888 --mnemonic-file ./injective.txt --key-name injective-888-relayer --hd-path "m/44'/60'/0'/0/0" --overwrite
caribic keys delete --chain v8-classic-1 --key-name relayer
```

### `caribic create-client`, `caribic create-connection`, `caribic create-channel`

Thin wrappers that run the corresponding Hermes IBC actions using the local Hermes binary/config.

```bash
caribic create-client --host-chain cardano-devnet --reference-chain v8-classic-1
caribic create-connection --a-chain cardano-devnet --b-chain v8-classic-1
caribic create-channel --a-chain cardano-devnet --b-chain v8-classic-1 --a-port transfer --b-port transfer
```

### `caribic demo token-transfer`

`caribic demo token-transfer` prepares direct Cardano-to-Cosmos or Cardano-to-Injective routes and runs token transfers against those channel ids. It defaults to Cosmos `v8-classic`. Both demos send a Cardano mock token first. Before the return transfer the local devnet wallet registers the voucher on the receiving Cardano channel if needed. The default return asset is `utest` for Cosmos and `inj` for Injective.

The Cosmos selector supports the currently testable Classic profiles:

```bash
caribic setup route --from cardano --to cosmos --to-network v8-classic
caribic demo token-transfer --chain cosmos --network v8-classic

caribic setup route --from cardano --to cosmos --to-network v10-classic
caribic demo token-transfer --chain cosmos --network v10-classic
```

Selecting `v10-v2` is recognized but returns an explicit deferred-testing
error until the Cardano/Hermes IBC v2 workflow is implemented and ready to
exercise.

`CARIBIC_TOKEN_TRANSFER_AMOUNT` sets the outgoing Cardano token amount in base units. It defaults to `12345`.

If your machine is slower, tune retry windows in `caribic/config/default-config.json` (or whichever file you pass via `--config`).

Operator-facing retry/timeout tuning is configurable in one place: `caribic/config/default-config.json` by default.
The shipped Gateway health-check defaults are:

```json
{
  "health": {
    "gateway_max_retries": 60,
    "gateway_retry_interval_ms": 1000
  }
}
```

These values are read directly from the selected config file (default: `caribic/config/default-config.json`).
If the default config file is missing, caribic fails fast at startup.
If a required key is missing or set to `0`, caribic now fails fast with an explicit config error.

## `caribic test`

Runs end-to-end integration tests that validate the bridge plumbing from the outside, using Hermes to drive the gRPC Gateway and verifying on-chain effects via the Cardano handler state root. The general workflow to run the tests would be 

```bash
cd caribic
cargo install --path . --force
cd ..
caribic check
caribic install
caribic start --clean
caribic chain start --chain cosmos --network v8-classic
```

then wait for services to boot up, then 

```bash
caribic health-check
```

to make sure all the services are healthy, then 

```bash
  caribic test
  ```

### Focused probabilistic-client recovery test

`caribic test --light-client` runs the live `recover-client` scenario separately
from the legacy numbered suite. It requires a clean local Cardano stack and a
fresh Classic Cosmos profile; do not retain an old profile with
`--chain-flag stateful=true`.

```sh
caribic start --clean
caribic chain start --chain cosmos --network v8-classic
caribic test --light-client recover-client \
  --chain cosmos \
  --network v8-classic
```

The value may be omitted (`--light-client` means `recover-client`), and the
default target is `cosmos` with `v8-classic`. Select `v10-classic` to run the
same Classic recovery semantics through the ibc-go v10 API. `v10-v2` is
rejected until the Cardano/Hermes IBC v2 route adapter is available.

The scenario creates a subject client and a route that uses it, relays a packet,
allows the subject to expire naturally, and recovers the original subject ID
from an active, strictly newer substitute through the real governance path. It
then verifies the original connection and channel ends, outstanding commitment
sequence lists, Cosmos channel counters, voucher balance, and denomination
trace are unchanged. It also preserves a live timed-packet commitment and its
Cosmos sender/escrow balances across recovery. A post-recovery packet drives an
ordinary update and membership proof before that timeout exercises
non-membership over the original route. The test never fabricates misbehaviour
merely to make an active client recoverable. The [recovery scenario](../chains/cosmos/scripts/run_light_client_recovery.sh) also compares the Cardano escrow output before and after recovery.

This destructive local test temporarily restarts the Gateway and takes over Hermes packet delivery. See the [recovery procedure](../cosmos/cardano-probabilistic-light-client-core/README.md#recover-a-client).

Let the command finish so it can restore the Gateway configuration and restart
Hermes. If the process is forcibly interrupted, restore
`CARDANO_CLIENT_TRUSTING_PERIOD_SECONDS` in `cardano/gateway/.env` (the standard
local value is `315360000`), recreate the Gateway app with
`docker compose -f cardano/gateway/docker-compose.yml up -d --force-recreate app`,
and run `caribic start relayer --network local` before continuing.

### Local v8 staged verification checks

Run `caribic test --light-client challenge-recovery --chain cosmos --network v8-classic` for signed receipt-backed challenges, two-account upload interference and authorized recovery.

These tests use isolated SDK applications with a controlled host clock. They exercise the only supported snapshot format. The former inline-format process and software-upgrade fixtures have been removed. These checks do not certify host software upgrades or public-chain inclusion timing.

### What the numbered suite tests

The legacy numbered suite is ordered and will **skip** later tests if prerequisites are not met, for example if no direct channel exists or if a known limitation is hit.

- **Test 1**: validates required services are running, including Cardano, Gateway, Hermes, and the selected local target chain.
- **Test 2**: runs the Hermes-native `health-check` to confirm Hermes can connect to the Gateway gRPC endpoint and the direct counterparty chain.
- **Test 3**: reads the handler UTXO and validates an `ibc_state_root` exists and looks sane.
- **Test 4**: creates a Tendermint client for the target chain on Cardano, then checks that the `ibc_state_root` changes.
- **Test 5**: queries client state back via Hermes.
- **Test 6**: updates the Cardano-hosted Tendermint client with new target-chain headers.
- **Test 7**: creates a direct Cardano-to-target IBC connection.
- **Test 8**: creates a direct ICS-20 transfer channel.
- **Test 9**: queries Cardano channel proofs at exact historical heights through Gateway and Hermes before token transfers run.
- **Test 10**: uses the local devnet wallet to register the voucher before it transfers target-chain tokens to Cardano, relays packets, verifies voucher minting and `ibc_state_root` changes, and captures voucher identity for later checks.
- **Test 11**: round-trips that voucher back to the target chain, verifies voucher burn and denom-trace reverse lookup still succeeds.
- **Test 12**: transfers Cardano native `lovelace` to the target chain, verifies Cardano escrow, target-chain voucher minting, and denom-trace reverse lookup.
- **Test 13**: round-trips that target-chain voucher back to Cardano, verifies burn plus unescrow, and checks balance recovery within a fee budget.

### Troubleshooting tips

- The command prints a summary of passed/skipped/failed tests at the end.
- If Test 2 fails, the suite aborts early because the remaining tests depend on Hermes talking to the Gateway.
- Hermes daemon logs are typically written under `~/.hermes/` (see `caribic start` output for the exact log path).
- If you are debugging flakes, rerun with higher verbosity:

```bash
caribic --verbose 5 test
```

## Full Test: Cardano Preprod to Injective Testnet

End-to-end walkthrough for bridging Cardano **preprod** to the **public Injective testnet** (`injective-888`). The public Injective testnet has the Cardano light client registered and allowed, which you can verify with:

```bash
curl -s https://testnet.sentry.lcd.injective.network/ibc/core/client/v1/params
# => {"params":{"allowed_clients":["06-solomachine","07-tendermint","08-cardano-probabilistic"]}}
```

You will need:

- A **funded preprod signing key** (`DEPLOYER_SK`) — it pays for the bridge deployment and doubles as the Hermes `cardano-relayer` key.
- A **funded Injective testnet account** — unfunded accounts return `NotFound` and the IBC handshake fails.
- External preprod **Kupo** and **Ogmios** endpoints (e.g. [Demeter](https://demeter.run)) with whatever authentication those endpoint forms require.

The two keys can be generated and funded with the provisioning scripts in [`caribic/tools/`](tools/README.md) — each script generates (or reuses) the key material under `~/.caribic/`, prints the address together with faucet instructions, and waits until the account is funded:

```bash
deno run --allow-net --allow-read --allow-write --allow-env caribic/tools/provision-preprod-deployer.ts
deno run --allow-net --allow-read --allow-write --allow-env caribic/tools/provision-injective-testnet-key.ts
```

> [!NOTE]
> Why external Kupo/Ogmios? Ogmios speaks the node-to-client protocol over a **local socket**, so running it locally would also require a fully synced public-network node. Caribic therefore requires external Kupo and Ogmios endpoints for both preprod and preview and rejects `CARDANO_KUPO_MODE=local`.

### 1. Understand the managed public-network services

For preprod and preview, Caribic never starts its local `cardano-node`, Kupo, Ogmios, or Ogmios proxy services, regardless of local network configuration. It manages only Postgres and the Yaci history follower; Yaci and the Gateway's block-witness fetch use the external raw relay configured by `CARDANO_CHAIN_HOST`, while transaction building and submission use the external Kupo/Ogmios endpoints.

The built-in profiles carry the correct chain identities and protocol magic (`1` for preprod and `2` for preview), so no custom Caribic config is needed. Rebuild the CLI with `cargo install --path caribic --force` after changing branches.

Preview is the only bundled bridge deployment. The obsolete Preprod manifest and cost report have been removed. The Preprod profile's default artifact paths are output locations for a fresh deployment; joining an existing Preprod bridge requires supplying a compatible manifest with history-bootstrap metadata.

To run a relayer for an existing deployment, set the selected network profile's `bridge_manifest_path` to that deployment's trusted public manifest and use `caribic start relayer --network preprod` (or `preview`). Relayer startup requires the manifest, signing key and configured endpoints; it does not require `bridge-manifest.json`. Hermes snapshots the manifest and uses it for independent signing checks. This command starts the relayer against an already configured Gateway; it does not deploy contracts or synchronize the Gateway's history. Configure the Gateway and history services separately for the same deployment. Public manifests must include the verified `history` replay checkpoint and HostState creation output. Caribic uses that deployment checkpoint even when a recent checkpoint remains in the environment.

### 2. Configure the preprod endpoints in the gateway env

`caribic start --network preprod` validates `cardano/gateway/.env` and refuses to launch the public Cardano runtime if required endpoints are missing or malformed. Create/extend `cardano/gateway/.env` (start from `.env.example`) with a raw preprod relay and your external Kupo/Ogmios endpoints:

```bash
# Raw preprod relay used by Yaci history sync and gateway block-witness fetch (node-to-node)
CARDANO_CHAIN_HOST=preprod-node.play.dev.cardano.org
CARDANO_CHAIN_PORT=3001

# External Kupo/Ogmios (remote mode). These public Demeter host forms require header keys.
CARDANO_KUPO_MODE=remote
KUPO_ENDPOINT=https://cardano-preprod-v2.kupo-m1.dmtr.host
KUPO_API_KEY=<your-kupo-api-key>
OGMIOS_ENDPOINT=https://cardano-preprod-v6.ogmios-m1.dmtr.host
OGMIOS_API_KEY=<your-ogmios-api-key>
```

`CARDANO_CHAIN_HOST` must be a raw relay reachable over the node-to-node protocol — caribic rejects `cardano-node` here. The protocol magic (1) is applied automatically from the preprod profile.

For Preview, use `preview-node.play.dev.cardano.org:3001`, Preview Kupo/Ogmios endpoints, and `--network preview`. The first successful checkpoint write records the selected network alongside the chain id, magic, and checkpoint. Do not reuse one network's env file for the other: stop the whole current stack, start again from `.env.example`, configure the target endpoints, and generate a new checkpoint before switching.

**Where the Demeter API keys go:** the unauthenticated host forms shown above require separate `KUPO_API_KEY` and `OGMIOS_API_KEY` values. Caribic and the Gateway authenticate Kupo's base host with the `dmtr-api-key` header; for Ogmios HTTP JSON-RPC they derive Demeter's authenticated `<ogmios-api-key>.<base-host>` URL because header authentication on the base host can time out. Hermes uses the same split for its independent signing checks. If either configured endpoint already uses its matching key-in-hostname form, Caribic does not also create or pass a header-key file for it. Non-Demeter providers follow their own authentication rules. You may instead export `CARIBIC_CARDANO_NETWORK=preprod` together with `CARIBIC_KUPO_API_KEY` / `CARIBIC_OGMIOS_API_KEY` before `caribic start`; the network marker is mandatory for process overrides so stale Preprod values cannot cross into Preview. If you later run the transfer dApp (step 8), configured key values remain server-only and are passed there as `IBC_TRANSFER_KUPO_API_KEY` / `IBC_TRANSFER_OGMIOS_API_KEY`.

**Where the Blockfrost project id goes:** set `CARDANO_BLOCKFROST_PROJECT_ID=<id>` in `cardano/gateway/.env`. The `yaci-checkpoint --network ...` command also accepts `CARIBIC_BLOCKFROST_PROJECT_ID`, `CARDANO_BLOCKFROST_PROJECT_ID`, or `BLOCKFROST_PROJECT_ID` from the process environment. When using a process override with `caribic start`, set `CARIBIC_CARDANO_NETWORK=preprod` or `preview` too so credentials cannot cross networks. Caribic uses the project id for checkpoint queries, while Gateway uses it for epoch and pool history.

### 3. Resolve and persist a Yaci checkpoint

Preprod history must sync from a recent checkpoint, never from genesis. The default depth is `k + 1` blocks.

```bash
caribic yaci-checkpoint --network preprod --write-env
```

### 4. Start the preprod runtime and deploy the bridge

```bash
export DEPLOYER_SK=$(cat ~/.caribic/preprod-deployer.sk)   # or your own funded preprod signing key
export MIGRATION_GOVERNANCE_FILE=/path/to/governance.json
caribic start --network preprod
```

Every deployment requires an explicit `MIGRATION_GOVERNANCE_FILE`. It creates the same governed upgradeable bridge on each network. There is no legacy deployment option or backup-key claim command. Existing artifacts from earlier contract profiles require redeployment.

To replace the deployer, use `caribic deployer nominate-deployer --manifest <bridge-manifest.json> --successor <payment-key-hash> --signers <governor-key-hashes> --expires-at <milliseconds> --out <approval.json>`. The governance quorum signs the exported body. Set the operational Ogmios/Kupo environment and use `--wallet-address` for unsigned export, or `MIGRATION_EXECUTOR_SK` with `--submit` for a locally signed transaction. `--submit` does not collect signatures from other governors.

After the on-chain activation delay, run `caribic deployer graduate-deployer --manifest <bridge-manifest.json> --submit` with a funded executor. Neither the deployer nor the governors need to sign this execution. `caribic deployer inspect --manifest <bridge-manifest.json>` shows the approval and its time bounds. Governance can cancel a pending approval with `caribic deployer cancel`. The [handover](../docs/engineering-overview.md#cardano-contracts) keeps the custody addresses and existing claims in place. The new deployer gains no governance votes.

This starts postgres and the Yaci history services, deploys the IBC validators to preprod (artifacts exported to `manifests/preprod/`), starts the Gateway (gRPC on 5001), Hermes daemon, and IBC Transfer dApp, and injects the `injective-888` chain block (public sentry endpoints) into `~/.hermes/config.toml`. Verify with:

```bash
caribic health-check
```

A successful deploy is cached via the artifacts in `manifests/preprod/`; set `CARIBIC_FORCE_PREPROD_DEPLOY=1` to force a redeploy.

### 5. Add the Injective testnet relayer key

> [!IMPORTANT]
> This step requires step 4 to have completed: Hermes refuses to add a key for a chain that is not in `~/.hermes/config.toml`, and it is `caribic start --network preprod` that writes the `injective-888` chain block there. If you run `keys add` first, it fails with an error that only shows Hermes' startup INFO lines. (To stage the key without the full preprod start, `caribic chain start --chain injective --network testnet` also writes just the chain block.)

There is no bundled testnet key. Import your funded account's mnemonic with the Ethermint HD path (Injective uses `ethsecp256k1`, coin type 60). If you used the provisioning script, the mnemonic is at `~/.caribic/injective-testnet.mnemonic`:

```bash
caribic keys add --chain injective-888 \
  --mnemonic-file ~/.caribic/injective-testnet.mnemonic --key-name injective-888-relayer \
  --hd-path "m/44'/60'/0'/0/0" --overwrite
```

No local Injective node is needed — Hermes talks directly to the public testnet sentries.

### 6. Create the route (client, connection, channel)

```bash
caribic setup route --from cardano --to injective --to-network testnet
```

This creates the `08-cardano-probabilistic` client on Injective testnet and the Tendermint client for Injective on Cardano, then opens the connection and the transfer channel, restarting the Hermes daemon around the setup.

### 7. Exercise the route

```bash
caribic demo token-transfer --chain injective --network testnet
```

This sends a Cardano mock token to Injective and uses the local devnet wallet to register the INJ voucher before sending INJ to Cardano.

### 8. Run IBC Transfer on Cardano Preprod and Injective testnet

The IBC Transfer dApp uses `testnet` mode for this route. [Transfer dApp configuration](../dapps/ibc-transfer/client/README.md)

If you used `caribic start --network preprod` in step 4, the dapp is already
running in `testnet` mode at `http://localhost:3000/transfer`. To rebuild or restart
only the dapp, run:

```bash
caribic start dapp --network preprod --clean
```

To run the dapp as a standalone development process instead, configure it
manually:

```bash
cd dapps/ibc-transfer/client
cp env .env
```

Set at minimum:

```bash
NEXT_PUBLIC_IBC_TRANSFER_MODE=testnet
NEXT_PUBLIC_CARDANO_NETWORK=preprod
NEXT_PUBLIC_CARDANO_CHAIN_ID=1
NEXT_PUBLIC_CARDANO_IBC_CHAIN_ID=cardano-preprod
NEXT_PUBLIC_GATEWAY_TX_BUILDER_ENDPOINT=http://localhost:8000
IBC_TRANSFER_KUPMIOS_URL=<preprod-kupo-url>,<preprod-ogmios-url>
IBC_TRANSFER_KUPO_API_KEY=<your-kupo-api-key>
IBC_TRANSFER_OGMIOS_API_KEY=<your-ogmios-api-key>
```

Then:

```bash
HUSKY=0 yarn && yarn dev
```

(`HUSKY=0` skips the git-hooks install script, which fails inside the monorepo because the dapp client has no `.git` of its own. Also make sure each variable appears only once in `.env` — dotenv keeps the first occurrence, so leftover template placeholders above your real values win.)

With `IBC_TRANSFER_BASE_PATH` unset, the app serves at `http://localhost:3000/transfer` and the root URL redirects there. If you set `IBC_TRANSFER_BASE_PATH`, do so before starting the development server and include that prefix in the browser URL.

To run a transfer in the browser:

1. Open `http://localhost:3000/transfer`.
2. Install a Cardano wallet extension (for example VESPR, Eternl, or Lace), switch it to the **preprod** network, and fund the address via the [Cardano testnet faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/).
3. Install a Cosmos wallet extension (for example Keplr or Leap). The dapp suggests the Injective testnet chain to the wallet on connect; approve the "add chain" prompt. Fund the `inj...` address via the [Injective testnet faucet](https://testnet.faucet.injective.network/).
4. Connect both wallets from the header.
5. Wait until the route from step 6 is open and the Hermes daemon is running — the token selector stays empty until the planner finds an open, relayable channel.
6. Pick tADA on the Cardano side, choose the Injective destination, and submit. The transfer completes when the relayer delivers the packet and the voucher balance shows up in the Cosmos wallet (allow a few minutes for preprod stability waits).

Channels and denom traces are discovered at runtime through the planner and the bridge manifest, so the route created in step 6 is picked up automatically. Injective testnet RPC/REST endpoints default to public fallbacks and can be overridden via `NEXT_PUBLIC_INJECTIVE_RPC_ENDPOINT` / `NEXT_PUBLIC_INJECTIVE_REST_ENDPOINT`.

### Keeping the route alive

This guidance applies to the planned `v1.0.0` releases of the Cardano light client core and both ibc-go adapters. To test it before tags are published, build the destination application with the adapter and core from the same reviewed revision. Follow the [ibc-go v8 installation instructions](../cosmos/cardano-probabilistic-light-client-v8/README.md#test-v100) or the [ibc-go v10 installation instructions](../cosmos/cardano-probabilistic-light-client-v10/README.md#test-v100).

Build Caribic, Gateway and Hermes from the matching checkout, including its pinned `relayer` submodule. If the destination chain uses storage version `2`, coordinate the [host migration to version 3](../cosmos/cardano-probabilistic-light-client-core/README.md#upgrade-an-existing-client) before resuming relaying on the existing route.

The Hermes daemon automatically advances verified Cardano checkpoints before the client expires. Keep `mode.clients.enabled = true` and `mode.clients.refresh = true` in the Hermes configuration. The [tracked configuration](config/hermes-config.example.toml) already enables both. The old twenty-minute `hermes update client` shell loop is no longer required. Older application and relayer versions do not gain this behavior from a configuration change alone.

Client expiry uses `latest_checkpoint_timestamp`, the authenticated Cardano block time of the latest committed checkpoint. A rootless checkpoint advances verified history without requiring a HostState transaction or creating a new IBC proof root. An old HostState transaction therefore does not by itself expire the client. Checkpoint maintenance uses bounded observation transactions rather than one transaction containing the entire update gap. See the [checkpoint rules](../cosmos/cardano-probabilistic-light-client-core/README.md#create-a-client).

Fresh packet-proof heights also do not require a new HostState transaction. Ordinary observations authenticate the intervening Cardano block bodies and carry forward HostState and packet-lane state to a settled anchor. They can publish a proof-bearing consensus state even when that anchor has no HostState write. Packet-lane changes are tracked separately from HostState writes.

The tracked profile leaves automatic HostState heartbeats disabled. Local route setup and transfer commands wait for Gateway proof readiness directly. Existing configurations that contain `host_state_heartbeat_interval` still opt in to the worker. Remove that setting and restart Hermes to disable it. The manual `hermes tx host-state-heartbeat --chain cardano-devnet` command remains available for operational use once per epoch from its midpoint. The transaction must fit inside that epoch with a validity interval of at most two minutes. A heartbeat preserves the root and cannot replace client refreshes.

Gateway defaults to and requires at least a 48-hour trusting period in probabilistic mode. Keep the daemon and its Gateway and history services running with funded signing accounts. Laptop sleep or stopped services interrupt maintenance and do not extend the Cardano trusting period. Monitor the committed client status and `latest_checkpoint_timestamp` to confirm renewal. Uploading evidence or proposing an epoch table alone does not renew it.

After downtime, run `caribic start --network preprod` and wait until `/health/ready` reports `ready`. Check both clients' status before changing the route. If both remain active, reuse the existing clients, connection and channel while Hermes resumes maintenance. If the Injective-side Cardano client has expired or frozen, ordinary updates cannot revive it. A compatible active substitute can recover the same client ID through governance while preserving the route, escrow and voucher denominations. Follow the [recovery runbook](../cosmos/cardano-probabilistic-light-client-core/README.md#recover-a-client). Create a replacement route only when compatible recovery is unavailable. A stale HostState transaction alone is not a reason to rebuild it.

### Troubleshooting

- Hermes only reads `~/.hermes/config.toml` at startup — after manual config changes run `caribic stop relayer` then `caribic start relayer --network preprod`.
- A Gateway that dies with an unhandled WebSocket error (visible via `docker logs gateway-app`) has lost its remote Kupo/Ogmios connection; restart it with `docker start gateway-app`. Until it is back, Hermes reports Cardano queries as `Configuration error: wrong configuration type`.
- `caribic keys add --chain injective-888` failing with output that ends after Hermes' INFO startup lines means the `injective-888` chain block is missing from `~/.hermes/config.toml` — complete step 4 first (see the note in step 5).
- `NotFound` account errors on Injective mean the relayer address is unfunded.
- Hermes errors like `unknown header type: /ibc.lightclients.probabilistic.v1.ProbabilisticHeader` mean the compiled relayer binary is older than the `relayer/` submodule checkout — rebuild it with `cd relayer && cargo build --release --bin hermes`. (Hermes reports errors on stdout, so caribic may show such failures with an empty message.)
- If client creation on Injective fails with an unsupported client type, re-check the `allowed_clients` query at the top of this section.

If a rollover stays pending, check whether the relayer submitted the Mithril certificate for the incoming epoch. Waiting longer cannot certify its stake table. See [Mithril certificate availability](../RISKS_AND_LIMITATIONS.md#dependence-on-mithril-stake-certificates).
