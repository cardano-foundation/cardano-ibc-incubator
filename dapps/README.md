# Frontends

For public testnets, Caribic starts the IBC Transfer dApp after Gateway and Hermes
are ready. It can also be managed independently:

```bash
caribic start dapp
caribic stop dapp
```

Local mode uses the `v8-classic` Cosmos fixture (`v8-classic-1`). Public testnet
and mainnet modes use Injective. The UI supports transfers. Local UI startup
through Caribic remains disabled. Use the Compose commands below for local mode.

The explorer UI remains optional and is not part of the default Caribic stack.

Use the dedicated frontend compose stack to run either UI outside Caribic:

```bash
export IBC_TRANSFER_CARDANO_BRIDGE_MANIFEST_FILE="$PWD/cardano/offchain/deployments/bridge-manifest.json"
docker compose -f dapps/docker-compose.yml -f dapps/docker-compose.manifest.yml up --build ibc-transfer-client
docker compose -f dapps/docker-compose.yml up --build ibc-explorer
```

To run both:

```bash
docker compose -f dapps/docker-compose.yml -f dapps/docker-compose.manifest.yml up --build
```

Default host ports:

- IBC Transfer: `http://localhost:3000/transfer`
- Explorer UI: `http://localhost:8081`

`ibc-explorer` publishes on `8081` by default.

Default local endpoints target the host-published bridge services:

- Local Cosmos RPC: `http://localhost:26757`
- Local Cosmos REST: `http://localhost:1327`
- Gateway: `http://localhost:8000` for historical intent and packet events
- GraphQL/SubQuery: `http://localhost:3001/v1/graphql` for explorer only
- Kupo/Ogmios: `http://localhost:1442,http://localhost:1337`

Caribic mounts the active network's bridge manifest read-only. For a separately
hosted manifest, omit `docker-compose.manifest.yml` and set
`NEXT_PUBLIC_CARDANO_BRIDGE_MANIFEST_URL` to a versioned URL for your deployment.
See [IBC Transfer](ibc-transfer/client/README.md) for provider requirements and
what remains available during a Gateway outage.
