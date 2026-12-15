# IBC Transfer

## Overview
This Next.js frontend supports Cardano transfers with the local `v8-classic`
Cosmos fixture or Injective in public testnet and mainnet modes.

Before broadcasting a Cardano transfer, the browser saves the signed transaction,
its locally calculated hash and the information needed to track it. The recovery
record is encrypted with a browser-generated, non-exportable key held in IndexedDB. If storage
is unavailable, the transfer is not broadcast. After a lost submission response
or a page refresh, tracking resumes and **Retry saved transaction** resends the
same transaction without another signature or a new payment. An uncertain
submission blocks starting another transfer until submission is acknowledged or
the funded request is observed on chain. Expired transactions are not rebuilt
automatically.

Before upgrading an existing deployment, stop the dApp using the previous checkout. Update your scripts to use the Compose service `ibc-transfer-client` or the published image `cardano-ibc-transfer-client` and rename your environment variables as shown below. Keep the same browser origin so pending transfers can migrate on the next visit.

## Setup
Create `.env` files with the following variables. Chain settings are read when
the server starts; the optional base path is the one exception because Next.js
fixes it while building the application:

| Variable                                | Meaning                                                                                                                                 | Note                                                                     |
|-----------------------------------------|:----------------------------------------------------------------------------------------------------------------------------------------|:-------------------------------------------------------------------------|
| IBC_TRANSFER_BASE_PATH                      | Optional URL prefix passed to the container as a build argument                                                                         | Default: empty (served at `/`); an already-built image cannot change this |
| NEXT_PUBLIC_IBC_TRANSFER_MODE               | Overall topology                                                                                                                         | `local`, `testnet`, or `mainnet`                                          |
| NEXT_PUBLIC_CARDANO_NETWORK             | Cardano network label used by runtime config and UI                                                                                     | `devnet`, `preprod`, `preview`, or `mainnet`; inferred from chain IDs if unset |
| NEXT_PUBLIC_CARDANO_CHAIN_ID            | Network magic of Cardano chain                                                                                                          | 42 for local/devnet, 1 for preprod, 2 for preview                        |
| NEXT_PUBLIC_CARDANO_IBC_CHAIN_ID        | Cardano IBC chain identifier                                                                                                             | `cardano-devnet`, `cardano-preprod`, `cardano-preview`, or `cardano-mainnet` |
| NEXT_PUBLIC_LOCAL_COSMOS_RPC_ENDPOINT    | RPC end-point of local Cosmos fixture                                                                                                          | Default: http://localhost:26757                                          |
| NEXT_PUBLIC_LOCAL_COSMOS_REST_ENDPOINT   | Rest end-point of local Cosmos fixture                                                                                                         | Default: http://localhost:1327                                           |
| NEXT_PUBLIC_INJECTIVE_RPC_ENDPOINT | Injective RPC endpoint | Defaults to the public testnet endpoint in `testnet` mode. Required for `mainnet`. |
| NEXT_PUBLIC_INJECTIVE_REST_ENDPOINT | Injective REST endpoint | Defaults to the public testnet endpoint in `testnet` mode. Required for `mainnet`. |
| NEXT_PUBLIC_GATEWAY_TX_BUILDER_ENDPOINT | Rest end-point of gateway                                                                                                               | Default: http://localhost:8000. This is only used as the default bridge-manifest host when `NEXT_PUBLIC_CARDANO_BRIDGE_MANIFEST_URL` is unset. |
| NEXT_PUBLIC_CARDANO_BRIDGE_MANIFEST_URL | URL of the public Cardano bridge manifest                                                                                               | Default: `${NEXT_PUBLIC_GATEWAY_TX_BUILDER_ENDPOINT}/api/bridge-manifest` |
| IBC_TRANSFER_KUPMIOS_URL                    | Server-only URLs of Kupo and Ogmios. Never use `NEXT_PUBLIC_` here because an authenticated Demeter hostname may contain its API key.    | Default: "http://localhost:1442,http://localhost:1337"                   |
| IBC_TRANSFER_KUPO_API_KEY                   | Server-only Kupo API key                                                                                                                 | Optional for endpoints that do not require authentication                 |
| IBC_TRANSFER_OGMIOS_API_KEY                 | Server-only Ogmios API key                                                                                                               | Optional for endpoints that do not require authentication                 |
| NEXT_PUBLIC_FORWARD_TIMEOUT             | Timeout for packet forwarding                                                                                                           | Default: "60m"                                                           |


The browser never receives Kupmios endpoints or credentials. Provider access,
denom-trace lookup, and Cardano transaction construction use same-origin Next
API routes; the server holds the Kupo and Ogmios configuration.

## Bridge governance

Open `/admin` to see the bridge's current signer keys and quorum. Connect a governor wallet and select an action and the governors who will sign. The selected address needs ADA for fees and collateral. Share the signing link with the other governors. Each wallet reviews and signs the same transaction. Once all selected keys have signed, anyone with the link can submit it. Reopening issuance requires a new vote followed by a separate transaction after the delay.

The dApp reads the signer policy from the live bridge registry. Signing links are specific to one transaction body. If the transaction expires or its bridge inputs change, prepare a new transaction and collect fresh signatures.

The server stores transactions and their public witnesses in SQLite. The Compose service persists them in the `governance-sessions` volume. For another deployment, set `IBC_TRANSFER_GOVERNANCE_DIR` to a writable persistent directory on the server that handles signing requests.

## Running
After set up the `.env`, run:
```bash
npm ci --legacy-peer-deps && npm run dev
```

## Containerized local run
Caribic starts this frontend for public testnet routes. Local mode can be run
through Compose. Caribic also provides these commands for supported networks:

```bash
caribic start dapp
caribic stop dapp
```

To run it directly through Compose instead:

```bash
docker compose -f dapps/docker-compose.yml up --build ibc-transfer-client
```

By default the container is published on `http://localhost:3000`. Override
that with `IBC_TRANSFER_HOST_PORT` if needed.

See [dapps/README.md](../../README.md) for compose variables and default local endpoint wiring.

## Note
This project requires Node.js 22.13 or newer for the shared transaction runtime's SQLite support.
