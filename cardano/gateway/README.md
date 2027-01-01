# Cardano Gateway

The Gateway is a NestJS/TypeScript service that exposes IBC query and transaction
building APIs for Cardano. It queries chain data, prepares proofs and unsigned
transactions with Lucid Evolution, and tracks confirmed IBC state updates. Hermes
validates and signs relayer transactions before submitting them to Ogmios.

Transfer `signer` values must be a Cardano payment-key address in bech32 or hex
form or a 28-byte payment key hash. Wallet lookups reject malformed addresses and
Kupo query patterns before making provider requests.

Packet deployments retain `packet-lanes-v1` and require `receipt_storage: "merkle-history-v1"` in their manifest. Receipts and acknowledgement hashes remain in the lane's Merkle tree while their datum fields stay empty. The Gateway rebuilds proofs from canonical raw transactions retained by Yaci and checks every continuation root. Keep that history available when restarting or moving the Gateway. This requires fresh Cardano scripts and deployment artifacts. Changing a manifest marker does not migrate existing contracts. The Go light-client modules and packet proof format are unchanged. ICS-20 lanes retain receipts and acknowledgements permanently and cannot be pruned. The separate legacy channel format still supports authenticated cleanup for other application ports.

Packet trees adapt the existing incremental SQLite tree to share immutable nodes between lane versions. Clones copy root pointers. A changed leaf updates its 64 ancestors and a separate numeric sequence index. Historical queries preserve the latest checkpoint and concurrent requests for the same version share reconstruction. Packet lists paginate through the sequence index. Snapshot queries read canonical lane metadata without building Merkle trees.

Transfer packet lists default to 100 records and support pages of up to 4096 records. `PacketAcknowledgements` applies `packet_commitment_sequences` before pagination when the requested sequence list is nonempty. Treat `next_key` as opaque and keep the same channel, sequence filter and ordering on continuation requests. The cursor preserves the last sequence and the accepted block's height and hash. If that block rolls back or an older numeric cursor is rejected, restart enumeration without a continuation key.

The Gateway stores packet history in `packet-lanes.db` under `CONSENSUS_HISTORY_CACHE_DIR` (default `.consensus-history`). The Compose volume preserves it across restarts. Give each Gateway its own file. Set `PACKET_LANE_HISTORY_DB` to override the path or use `:memory:` for ephemeral tests.

`PACKET_LANE_HISTORY_MAX_VERSIONS` sets the number of checkpoints to retain per lane. It defaults to `256` and must be a positive integer. The Gateway checks the original output and canonical block before reusing a saved checkpoint. Older proofs require replay from Yaci.

Unsubmitted transactions keep their changes in memory. The Gateway reclaims unused nodes in small batches once readers release their trees. Cleanup resumes after restart. SQLite reuses freed pages and the file can stay at its previous size. Monitor disk usage because live receipts and acknowledgements still grow with traffic.

The `/health/ready` proof check defaults to 25 seconds. For slower hosted providers, set `GATEWAY_READINESS_PROOF_TIMEOUT_MS` to a positive integer up to `300000`, for example `120000` for two minutes. This bounds the proof evaluation after the live HostState lookup, not the entire HTTP request. A timeout returns HTTP 503 with reason `proof_check_timeout`. It leaves stability unconfirmed and does not mean that the stability thresholds failed. Increasing this deadline does not change proof acceptance rules.

Probes for the same `HostState` output share one proof check. Each probe has its own deadline. If a probe times out, the Gateway waits for the running check to finish before starting another. Probes that see a different `HostState` output report `not_ready` in the meantime.

## Published Container Image

The shared [image workflow](../../.github/workflows/publish.yaml) publishes same-repository PR images and merged `main` images to the configured private registry. Fork and Dependabot PRs build without publishing or registry credentials. Main images include a commit-specific tag and a moving `main` tag. Hermes is rebuilt when the relayer pin or its image build inputs change. Public releases still require component version tags.

Public Gateway releases use Git tags such as `gateway/v2.0.2`, matching the version in `package.json`. The tag must point to a commit already on `main`. The published image is named `cardano-ibc-gateway` and its Docker tag omits the `gateway/` prefix, for example `v2.0.2`. The GitHub Release lists the published public image references, digests and pull commands.

The exact tagged commit must have a successful `main` CI run. Every built image is smoke-tested before publishing, including PR images and builds without publishing. Gateway startup uses isolated test databases and a synthetic devnet fixture. Hermes runs its version and offline configuration checks. The transfer client serves its runtime configuration, page and static assets. For example, repeat the gateway check locally with `node scripts/ci/image-smoke.mjs gateway cardano-ibc-gateway:latest` and Docker running.

Release publishing refuses to overwrite an existing version in any registry. Deploy using the `image@sha256:...` reference from the release, and keep the previous digest for rollback. If only GitHub Release creation fails, rerun that failed job. A partially published image release needs recovery from the existing digest, not another build over the same version.

A repository administrator must import [the release tag ruleset](../../.github/release-tag-ruleset.json) in Settings → Rules → Rulesets to prevent component tags from being moved or deleted. The file alone does not activate protection. Registry administrators should also enable immutable release tags where supported and restrict public image writers. The workflow's preflight checks do not prevent another publisher racing a push.

Published images include tracked bridge manifests at `/usr/src/app/manifests`.
For example, set `BRIDGE_MANIFEST_PATH=/usr/src/app/manifests/preview/cardano-preview-bridge-manifest.json`
to start the Gateway against the shared Cardano Preview bridge deployment.
Preview is the only bundled bridge deployment; Preprod requires an operator-supplied compatible manifest or a fresh deployment.
Tagged GitHub releases also attach a `cardano-gateway-manifests-<tag>.tar.gz`
archive containing the same tracked manifest files.

## SendPacket Escrow Flow

This sequence shows the user-funded escrow transfer path from request to on-chain submission.

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant F as Frontend
  participant T as Gateway Tx Service
  participant L as Lucid Service
  participant W as User Wallet
  participant H as Hermes
  participant N as Cardano Node
  participant K as Kupo
  participant Y as Yaci Bridge History

  U->>F: Enter amount and destination
  F->>T: MsgTransfer request
  T->>L: build unsigned sendPacket (escrow)
  L-->>T: channel/client/module UTxOs
  T->>L: find sender UTxOs
  alt sender UTxOs missing
    T-->>F: error (fail immediately)
  else sender UTxOs found
    T->>L: create unsigned escrow tx using sender UTxOs
    L-->>T: unsigned tx
    T-->>F: unsigned tx bytes
    F->>W: request signature
    W-->>F: signed tx bytes
    F->>H: hand off signed tx
    H->>N: submit signed tx
    N-->>H: tx hash
    N-->>K: new UTxOs indexed
    N-->>Y: tx evidence and bridge history indexed
  end
```

Related diagrams:

- [System architecture](../../README.md#architecture)
- [Voucher registration](../../docs/engineering-overview.md#voucher-registration)

### Registering a voucher

Before sending ATOM to Cardano, open **Register asset** in the transfer app or post `full_denom` and `signer` to `/api/cardano/vouchers/register`. The SDK exposes `isVoucherRegistered(fullDenom)` and `buildVoucherRegistration(fullDenom, signer)`. Check the channel, fee and locked ADA before signing. If another registration spends the same bucket first, check the registration again before rebuilding.

For `transfer/channel-7/uatom`, the token name starts with the fungible asset label `0014df10` followed by the 28-byte BLAKE2b hash of the trace. Replace the label with `000643b0` under the same policy to find the reference NFT. Verify its script address, quantity and datum and recompute the hash. The Cosmos `ibc/` denomination uses SHA-256 of the full trace.

### Packet settlement and escrow consolidation

A return or refund can spend at most five authenticated escrow deposits. If enough backing is available but the five largest deposits fall short, the Gateway combines them. Hermes authorizes the consolidation against the original packet, waits for confirmation and requests settlement again. The Gateway excludes deposits reserved by another transaction. It only consolidates when the available backing covers the packet.

Consolidation keeps the principal and the surviving deposit’s reserve in escrow. Each removed deposit’s reserve goes back to its owner. The relayer pays the fee from its wallet. After eight consolidations Hermes asks the caller to resume the request. Confirmed consolidations carry over, and the packet remains pending until settlement succeeds.

## Bridge Discovery Manifest

The Gateway exposes the discovery fields of the bridge manifest at `GET /api/bridge-manifest` and the Cardano gRPC `Query/BridgeManifest` method. Deployment writes `cardano/offchain/deployments/bridge-manifest.json` and Caribic publishes it at the configured network path. Gateway requires `BRIDGE_MANIFEST_PATH`. The same document supplies deployment and maintenance tools with applied scripts, full reference UTxOs, migration metadata and the backup nominee. `npm run publish:bridge-manifest -- <manifest-path> <output-path>` validates an existing manifest against retained history before publishing a copy. It does not convert deployment formats.

Publication installs missing or stale local dependencies and rebuilds their generated output. Dependency freshness is checked using a SHA-256 fingerprint of each package manifest and lockfile together with the Node major version, npm version, operating system and architecture. The fingerprint is saved only after installation succeeds.

Manifest schema v4 adds the packet-history-prune reference validator and is intentionally incompatible with older deployments. The pruning replay floor and receive high-water mark extend `ChannelDatum`, so adopting v4 requires a fresh Cardano protocol deployment and new channels rather than reusing v2/v3 script UTxOs.

The strict ICS-20 Classic JSON codec also changes the transfer-module and voucher-policy script hashes. New deployments publish `ics20_packet_codec: "ics20-classic-json-v1"`; older schema-v4 manifests without that field are treated as `legacy-cardano-json`. The Gateway uses this deployment capability for receive, send, acknowledgement, and timeout construction, so packets committed under legacy scripts can still settle after a Gateway upgrade. A deployment adopting the strict codec must publish a newly generated manifest, register the new transfer module, and open new channels against that deployment. Existing module registrations and channels remain tied to the script hashes with which they were created.

## Historical Backend

Set `YACI_STORE_ENDPOINT` to the native Yaci Store REST URL. The provider must retain outputs, spends and raw blocks from the manifest checkpoint. Enable `store.assets.enabled=true`, `store.blocks.save-cbor=true` and `store.cardano.return-block-cbor=true`. Disable spent-output pruning with `store.utxo.pruning-enabled=false`. If the asset index was disabled at deployment, replay from before deployment to populate it.

The Gateway uses asset history to find outputs and address history to find spends, including burns in the same block. It checks transaction validity in the raw block. These routes were checked on Yaci Store `v2.0.2.1` and `v2.0.3`. For a standalone Gateway using hosted services, set `CARDANO_DOCKER_NETWORK_EXTERNAL=false` and configure the hosted Kupo, Ogmios and epoch providers. `GATEWAY_DB_*` configures the Gateway’s own application database.

| Gateway read | Native Yaci REST endpoint |
| --- | --- |
| Latest block and block by height | `/api/v1/blocks/latest` and `/api/v1/blocks/{height}` |
| Blocks in an epoch | `/api/v1/blocks/epoch/{epoch}` |
| Transaction location | `/api/v1/txs/{hash}` |
| Original transaction bodies, witnesses and validity | `/api/v1/blocks/{hash}/cbor` for the transaction's block |
| Historical NFT outputs | `/api/v1/assets/{unit}/transactions` |
| Tokens minted under a deployment policy | `/api/v1/assets/policy/{policy}/history` |
| Historical spends including burns with no replacement NFT | `/api/v1/addresses/{address}/transactions` |
| Pool registration candidates when no external provider is configured | `/api/v1/pools/registrations` with certificates checked in raw blocks |

### Consensus history cache

Proof-backed consensus history requires Node.js 22.13 or newer and retained Yaci REST history and raw block CBOR. `CONSENSUS_HISTORY_CACHE_DIR` selects the writable, disposable per-client SQLite cache directory (default `.consensus-history`); deleting it triggers authenticated chain replay, not loss of on-chain history. `CONSENSUS_HISTORY_MAX_OPEN_INDEXES` bounds open caches (default `64`), and `CONSENSUS_HISTORY_TIMEOUT_MS` bounds bootstrap discovery and live-provider waits (default `30000`).

The Docker image sets `CONSENSUS_HISTORY_CACHE_DIR` to `/var/lib/cardano-ibc/consensus-history` and creates that directory for the unprivileged `node` user. Docker Compose mounts the `consensus-history` named volume there, so the SQLite indexes survive Gateway container replacement. SQLite runs inside the Gateway; it does not need a separate service.

For deployments outside this Compose file, mount a persistent volume at the same path. A new Docker named volume inherits the directory's ownership from the image. An existing volume or host bind mount must be writable by the image's `node` user (UID/GID `1000:1000`). Removing the volume, including with `docker compose down --volumes`, discards the caches and requires replay from retained Yaci REST history.

### Historical IBC proofs

The Gateway stores one compressed public IBC tree per root in PostgreSQL in `ibc_tree_snapshots`. The `ibc_state_tree_cache` table maps lookup keys such as `current`, roots and HostState outputs to those snapshots. On the first startup after upgrading, the Gateway migrates the current snapshot and recent keys in one transaction. Stop older Gateway processes that share this database before upgrading.

`IBC_TREE_CACHE_MAX_HISTORY_ALIASES` limits historical lookup keys (default `128`). `IBC_TREE_CACHE_MAX_HISTORY_BYTES` limits compressed historical payloads (default `67108864` bytes). Both limits apply when the Gateway starts and after each save. The current tree is always retained outside those limits. Allow additional space for indexes, PostgreSQL maintenance and the current tree as it grows.

If a proof query requests a past height whose snapshot is missing or invalid, the Gateway reconstructs the tree from retained Yaci outputs and spends at that block. It includes historical client consensus leaves, connections, channels, packet state and port registrations, then verifies the result against the historical HostState root before serving the proof. The verified snapshot is cached by root and HostState output reference. Rebuilding it does not replace the live transaction-building tree. This uses the existing databases and needs no additional container or volume.

Historical public-tree reconstruction discovers NFT outputs and their consumers through indexed Yaci REST queries from deployment creation through the requested block. The bridge projection or a current UTxO snapshot alone is insufficient. Reconstruction pins and rechecks a REST block anchor, excludes failed/orphaned transactions and future outputs/spends, and checks for a rollback before returning. Incomplete history or a root mismatch stops the proof request; restore the provider's retained history before retrying. Concurrent requests for the same height and HostState share a rebuild, with at most four different rebuilds in progress and a 30-second timeout per REST request. The first request after cache loss takes longer as history grows.

Public manifests require `history.format: "cardano-history-v1"`, an explicit replay checkpoint and the original HostState creation output. Startup verifies retained deployment history before restoring/rebuilding the tree, and waits for providers and verified tree state before serving requests.

## Cardano Data Plane

The Gateway now uses two Cardano data planes with different responsibilities:

- Live data plane: `Ogmios + Kupo`
- Historical data plane: `Yaci REST`

Historical queries use Yaci's native block, transaction, asset and address endpoints. Raw blocks authenticate transaction bodies and validity. Historical public roots and private consensus roots must match their on-chain commitments before a proof is returned. PostgreSQL holds application state and the external pool-registration cache. No chain table mirror or bridge projection is required.

So the runtime split is:

- use `Ogmios` for live chain progression and exact inclusion tracking
- use `Kupo` for current live UTxO state
- use `Yaci` for historical bridge state and tx evidence

Stake-weighted stability also needs a pool-age lookup because active pools can have registered long before a bridge
deployment checkpoint. The Gateway first uses `gateway_pool_registration_cache`, then Yaci REST pool registration history checked against raw block certificates, then
Blockfrost pool updates for cache misses. Public-network epoch nonces, stake snapshots and historical pool registrations
also come from Blockfrost. Set `CARDANO_BLOCKFROST_PROJECT_ID` for the hosted API. The local devnet instead uses its
own Ogmios data and the HTTP epoch provider configured by `CARDANO_EPOCH_PARAMS_ENDPOINT`. Direct nonce reads from Yaci PostgreSQL are no longer supported.

## Installation

From the repository root, build the local packages before installing the Gateway. Their compiled output is generated locally.

```bash
npm ci --prefix proto-types
npm run --prefix proto-types build
for package in cardano-ibc-planner cardano-ibc-tx-builder cardano-ibc-trace-registry cardano-ibc-tx-builder-runtime
do
  npm ci --prefix "packages/$package"
  npm run --prefix "packages/$package" build
done
rm -rf packages/cardano-ibc-planner/node_modules
for package in cardano-ibc-tx-builder cardano-ibc-trace-registry cardano-ibc-tx-builder-runtime
do
  npm ci --prefix "packages/$package" --omit=dev
done
cd cardano/gateway
npm ci
```

## Running the app

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

### Transaction diagnostics

Detailed `evaluateTx`, `connectionOpenAck`, and `recvPacket` diagnostics are disabled by default.
Set `GATEWAY_DEBUG_DIAGNOSTICS=true` to enable them while investigating a failure. Records may
contain full transaction CBOR, additional UTxOs, packet data, and proofs, so treat them as private.

The Gateway writes asynchronously to `diagnostic-0.json` through `diagnostic-7.json` in
`cardano-ibc-gateway-diagnostics` under the OS temporary directory. Each file is at most 64 KiB
and the same slots are reused after restarts, limiting retained diagnostics to 512 KiB.
At most eight records can be queued or in flight. Extra records, oversized records, and write
failures are dropped without failing the request. Recent records may be lost on shutdown.

Set `GATEWAY_DEBUG_DIAGNOSTICS_DIR` to use another directory. The Gateway creates it with mode
`0700` and writes files with mode `0600`. An existing directory must be owned by the Gateway
user and have no group or other permissions. Use a separate directory for each Gateway process.

### Securing the Hermes gRPC connection

The default local stack publishes Gateway gRPC on host loopback and Hermes connects to
`http://localhost:5001`. Hermes rejects plaintext Gateway URLs whose host is not a loopback
address. A remote Gateway must therefore use an `https://` URL with a certificate whose name
matches that URL.

To terminate TLS in the Gateway itself, set both `GRPC_TLS_CERT_FILE` and
`GRPC_TLS_KEY_FILE` to PEM files visible inside the Gateway process. Setting only one makes
startup fail. Alternatively, terminate HTTP/2 TLS at a trusted gRPC-capable reverse proxy and
keep the proxy-to-Gateway hop on an isolated network. Hermes uses native trust roots and can add
a private CA with `gateway_tls_ca_file` in its Cardano chain configuration.

Transaction-building and submission RPCs can additionally require a bearer token. Put the same
non-empty token in files readable only by the Gateway and Hermes, then configure
`GRPC_AUTH_TOKEN_FILE` for the Gateway and `gateway_auth_token_file` for Hermes. The token is
client authentication and must be used with TLS whenever the connection is not loopback.

Hermes submits signed transactions directly through its trusted Ogmios connection. After
submission it calls `ibc.cardano.v1.CardanoMsg/ObserveTx` with only the canonical lowercase
transaction hash. Gateway waits for exact transaction evidence in the historical backend,
recomputes the confirmed transaction-body hash, verifies its HostState root against the exact
pending update created while building that transaction, and only then commits the update and
returns the inclusion height and events. Signed CBOR is not part of this RPC contract.

### API request limits

HTTP and RPC handlers share a per-process limit of `100` requests per second and `8`
simultaneous requests. Set `GATEWAY_API_RATE_LIMIT` and `GATEWAY_API_MAX_CONCURRENT` to
positive integers to tune these limits. The rate limit allows a burst of one second's budget
and refills continuously. Excess requests receive HTTP `429` or gRPC `RESOURCE_EXHAUSTED`
without starting the handler. There is no waiting queue. A disconnected request keeps its
concurrency slot until its handler finishes.

Query RPCs and REST remain accessible without a token. These limits do not bound the cost of
a single proof or reserve capacity for Hermes. Keep the Gateway on a trusted network or put
public endpoints behind a proxy with authentication and per-client limits. The optional
`GRPC_AUTH_TOKEN_FILE` still protects only transaction-building and submission RPCs.

## Test

CI runs the packet backlog check against a restored Yano snapshot. The snapshot contains a deployed bridge with a client, an open connection and channel, and initialized packet lanes. Production Gateway builders create that state through signed transactions. Counterparty commitments and proofs are generated fixtures. This check does not run a counterparty chain or Hermes relay.

Each run funds disposable wallets and submits five valid transfer intents plus seven unusable deposits. It exercises backlog draining, concurrent acknowledgements and wallet reservations. A real client update consumes the reference used by an abandoned transaction while its spending inputs remain available. Reset verification checks that the original snapshot state returns and newly created outputs disappear.

After building the contracts, shared TypeScript packages and Gateway, run `python3 scripts/ci/yano_snapshot.py --suite packets --distribution /path/to/yano-native-distribution --cache .deployment-smoke/yano-packets-fixture --output .deployment-smoke/yano-packets-run` from the repository root. Choose a new output directory each time. Add `--compare-fresh` to run the same assertions before and after restore. CI retains timings and logs in `yano-packets-results`. Snapshots are rebuilt when their genesis is at least one hour old to stay within Yano's forecast horizon. The saved client checkpoint is also checked against its trusting period. Changes to the fixture inputs or Yano runtime also invalidate the cache.

Packet transactions reserve their spending and collateral inputs while their unsigned transactions remain valid. Every transaction-runner wallet selection refreshes those reservations using the node's ledger clock. An abandoned packet therefore releases its inputs for client maintenance once its validity deadline passes, even when no further packet work occurs. A local clock ahead of the ledger does not expire a lease. If ledger time cannot be read, completion fails without releasing live reservations.

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Support and contributing

Report bugs and request features through the repository's
[issue tracker](https://github.com/cardano-foundation/cardano-ibc-incubator/issues).
See the [contribution guidelines](../../CONTRIBUTING.md) for development guidance
and the [security policy](../../SECURITY.md) for private vulnerability reports.

## License

The Cardano Gateway is part of the Cardano IBC Incubator and is licensed under
[Apache-2.0](../../LICENSE).

Connection and channel transactions use a two-minute validity window by default. Set `CARDANO_HANDSHAKE_TX_TTL_MS=300000` when sparse public-network blocks need a five-minute window. The setting accepts positive integer milliseconds up to `900000` and remains anchored to node ledger time and capped by its forecast safe zone. Choose a window supported by the deployed validators and relayer signing policy. Heartbeat, client-update and packet validity windows are unchanged.

Authoritative Ogmios UTxO queries can take longer on public networks. `OGMIOS_REQUEST_TIMEOUT_MS` controls their request deadline and defaults to `20000`. For a deployment where those queries take about a minute, `OGMIOS_REQUEST_TIMEOUT_MS=180000` provides a bounded three-minute deadline. Keep it below the calling relayer RPC deadline with enough time left for transaction construction. This changes query waiting time, not transaction validity.

The transfer planning API requires `COUNTERPARTY_CHAIN_ID` and
`COUNTERPARTY_REST_ENDPOINT` in the Gateway environment for the selected Cosmos
or Injective chain. These settings identify the destination chain and its Cosmos
REST API.
