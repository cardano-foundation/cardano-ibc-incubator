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
docker compose -f dapps/docker-compose.yml up --build ibc-transfer-client
docker compose -f dapps/docker-compose.yml up --build ibc-explorer
```

To run both:

```bash
docker compose -f dapps/docker-compose.yml up --build
```

Default host ports:

- IBC Transfer: `http://localhost:3000/transfer`
- Explorer UI: `http://localhost:8081`

`ibc-explorer` publishes on `8081` by default.

Default local endpoints target the host-published bridge services:

- Local Cosmos RPC: `http://localhost:26757`
- Local Cosmos REST: `http://localhost:1327`
- Gateway: `http://localhost:8000` as the default bridge-manifest host for the transfer UI
- GraphQL/SubQuery: `http://localhost:3001/v1/graphql` for explorer only
- Kupo/Ogmios: `http://localhost:1442,http://localhost:1337`

TODO: The demo dapps should not rely on the gateway long term. On this branch,
the transfer UI already uses shared local packages for Cardano denom-trace lookup,
route planning, and unsigned transfer tx building; the remaining default
Gateway dependency is bridge-manifest bootstrap unless a separate manifest URL
is configured.

Override any value by exporting the corresponding compose variable before
starting the service, for example:

```bash
export IBC_EXPLORER_HOST_PORT=18080
export IBC_TRANSFER_GATEWAY_ENDPOINT=http://localhost:8000
docker compose -f dapps/docker-compose.yml up --build ibc-transfer-client
```
