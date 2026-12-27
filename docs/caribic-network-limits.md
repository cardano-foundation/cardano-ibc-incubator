# Caribic network limits

Caribic pins local capacity limits to dated public-network snapshots instead of
accepting the defaults produced by each chain binary. This keeps local tests
from succeeding only because a simulator permits larger transactions, blocks,
validator sets, or evidence than the network it represents.

The values below were checked on 2026-08-27. Public-network parameters can
change through governance. Updating a snapshot must be an explicit repository
change with corresponding test updates.

| Local profile               | Modeled network            | Block bytes |   Block gas | Maximum validators |  Hermes gas | Hermes transaction bytes |
| --------------------------- | -------------------------- | ----------: | ----------: | -----------------: | ----------: | -----------------------: |
| `injective-777`             | Injective mainnet          |   4,194,304 | 150,000,000 |                 45 |  75,000,000 |                1,000,000 |
| `v8-classic`, `v10-classic` | Injective mainnet envelope |   4,194,304 | 150,000,000 |                 45 |  75,000,000 |                1,000,000 |
| `v10-v2`                    | Injective mainnet envelope |   4,194,304 | 150,000,000 |                 45 |         N/A |                      N/A |
| `cheqd-local`               | cheqd mainnet              |   3,000,000 |  30,000,000 |                125 |  30,000,000 |                1,000,000 |

| Modeled network | Evidence age in blocks | Evidence age | Evidence bytes |  Unbonding period | Historical entries |
| --------------- | ---------------------: | -----------: | -------------: | ----------------: | -----------------: |
| Injective       |                100,000 |     48 hours |      1,048,576 |           21 days |             10,000 |
| cheqd           |                 25,920 |     72 hours |          5,000 | 1,210,000 seconds |             10,000 |

Injective separately limits requested gas per transaction to 75,000,000, so
Hermes uses that value rather than the 150,000,000 block limit. The local
cheqd profile models no lower per-transaction cap, so its Hermes cap follows
its block limit. All configured Hermes profiles retain a
conservative 1,000,000 byte limit, and every local Cosmos node uses a 1,048,576
byte mempool limit. Local RPC request bodies allow 4,000,000 bytes so JSON and
base64 framing around a one-megabyte binary transaction does not become the
effective limit. This is a node-local transport allowance, not a consensus
parameter.

The generic ibc-go v8 and v10 profiles copy Injective's capacity envelope
because Injective is their current target. They still run stock `simd`, use a
synthetic fee denomination, and create one validator. A `max_validators` value
of 45 limits possible active validators; it does not make a one-validator test
exercise a 45-validator header. Stock `simd` does not contain Injective's
`txfees` module, so the generic chains cannot enforce Injective's 75,000,000
per-transaction gas rule in their ante handler; the generated classic Hermes
profiles enforce that ceiling for relayed transactions. Caribic does not
configure Hermes for `v10-v2` because that profile is not classic-route
compatible.

The local Cardano profile uses the 2026-08-27 snapshot. It allows 16,384 transaction
bytes, 90,112 block-body bytes, 16,500,000 transaction memory units,
10,000,000,000 transaction steps, 72,000,000 block memory units, and
20,000,000,000 block steps. The transaction-budget CI uses the same values and
keeps its existing 750-byte and 5% reserves.

Local ledger limits come from `chains/cardano/devkit/node.properties`.
The Plutus V3 cost model comes from the pinned protocol-11 snapshot in
`chains/cardano/config/protocol-parameters.json`.

The local Cardano ledger and evaluators target protocol version 11 with the
350-entry Plutus V3 cost model. The snapshot was captured on November 1, 2026
from the [mainnet Koios API](https://api.koios.rest/api/v1/cli_protocol_params). The profile pins cardano-node 11.1.3 and
Ogmios 7. Native Value operations require this ledger version. Smoke checks
verify both generated genesis and the running node's protocol parameters.

Fast governance periods, deterministic clocks, local token balances, and fee
prices remain test settings. They are not transaction or validator capacity
limits. Cardano preprod/preview and other public profiles connect to live
networks, so Caribic does not rewrite their node or consensus configuration.
The public Injective Hermes profile uses the corresponding cap
listed above.

Genesis and generated-home changes apply only to a newly generated local
chain. The generic and Injective profiles reject a preserved genesis with
different limits; other saved chains may retain their prior ledger parameters.
Remove preserved state or start Caribic in clean/stateless mode after changing
branches.

The transaction-budget job evaluates signed packet transactions against the
pinned ledger limits. It also reports separate size and execution estimates
for first issuance using a dense 64-level registration proof and both
512-byte ICS-20 wire fixtures. The estimates combine isolated components.
Use the signed packet-lane tests to measure complete transactions.

Sources:

- Injective consensus parameters at height 180448981: <https://sentry.tm.injective.network/consensus_params?height=180448981>
- Injective staking parameters: <https://sentry.lcd.injective.network/cosmos/staking/v1beta1/params>
- Injective transaction-fee parameters: <https://sentry.lcd.injective.network/injective/txfees/v1beta1/params>
- cheqd consensus parameters at height 25972518: <https://rpc.cheqd.net/consensus_params?height=25972518>
- cheqd staking parameters: <https://api.cheqd.net/cosmos/staking/v1beta1/params>
