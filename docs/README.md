# Bridge documentation

[**The Engineering Behind Cardano IBC**](engineering-overview.md) follows a transfer whose acknowledgement is delayed. It explains how the two chains verify the transfer and what must survive an upgrade.

For local setup, start with [Getting started](../README.md#getting-started) and [configuring Hermes](hermes.md). For a protocol review, see the [trust assumptions](../RISKS_AND_LIMITATIONS.md), [invariants and tests](INVARIANTS.md) and [commitment encoding](cardano-commitment-codec.md).

## Cardano light client on Cosmos

The shared core and both ibc-go adapters are targeting `v1.0.0`. Until the tags are published, test your adapter and the core at the same reviewed revision. [ibc-go v8](../cosmos/cardano-probabilistic-light-client-v8/README.md#test-v100) · [ibc-go v10](../cosmos/cardano-probabilistic-light-client-v10/README.md#test-v100)

Before installing `08-cardano-probabilistic`, review the [bootstrap requirements](probabilistic-light-client.md#new-client) and [settlement assumptions](engineering-overview.md#verifying-two-different-settlement-models).

The client has been tested on Babbage and Conway blocks individually. Continuous verification across the fork is still unverified. Before a Cardano fork changes a rule the client uses, test the running client across the boundary and arrange an authenticated update if needed. [Era and nonce rules](probabilistic-light-client.md#new-client)

Simulate bootstrap on the partner binary with the relayer’s gas settings. The last step hashes the stake table and verifies its certificate in the same transaction. The tested profile supports 5,376 active pools. Retained registrations and packet state also affect how many imports must land. An interrupted bootstrap can resume on the same client ID. An expired or frozen client requires governance recovery to keep its connection. [Resource limits](probabilistic-light-client.md#resource-limits) · [Client recovery](probabilistic-client-recovery.md#injective-operator-runbook) · [Bridge redeployment](state-preserving-redeployment.md)

## Architecture diagrams

[System architecture](../README.md#architecture) · [Gateway escrow flow](../cardano/gateway/README.md#sendpacket-escrow-flow) · [Voucher trace example](cardano-trace-registry.md#worked-example)
