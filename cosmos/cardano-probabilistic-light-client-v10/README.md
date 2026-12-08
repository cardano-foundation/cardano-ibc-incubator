# Cardano Probabilistic Light Client

This module packages the Cardano probabilistic IBC light client as a standalone Go module.

The client type is:

```text
08-cardano-probabilistic
```

The protobuf type URLs are:

```text
/ibc.lightclients.probabilistic.v1.ClientState
/ibc.lightclients.probabilistic.v1.ConsensusState
/ibc.lightclients.probabilistic.v1.ProbabilisticHeader
/ibc.lightclients.probabilistic.v1.Misbehaviour
/ibc.lightclients.probabilistic.v1.Height
```

## Module

```text
github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10
```

This initial module targets:

```text
github.com/cosmos/cosmos-sdk v0.53.3
github.com/cosmos/ibc-go/v10 v10.2.0
```

For chains that still use `ibc-go/v8.7`, use the sibling module at `cosmos/cardano-probabilistic-light-client-v8`.

The state machine lives in `cosmos/cardano-probabilistic-light-client-core/state`. This module keeps the `ibc-go/v10` interfaces, registered protobufs, codecs, proof-value conversions, and events. Put changes to verification, checkpoints, time rules, or recovery in the shared core. See the [core README](../cardano-probabilistic-light-client-core/README.md) for regeneration and testing instructions.

## Test v1.0.0

The ibc-go v10 adapter and shared core are both targeting `v1.0.0`, which requires Mithril-certified stake for every epoch. Until those tags are published, test the reviewed revision from your chain application's Go module with Go 1.26.11.

```sh
GOWORK=off go get \
  github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10@02d55e8e833d \
  github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core@02d55e8e833d
```

Pin both modules. At this revision the adapter builds inside the repository through a local `replace` directive. Go ignores that directive in a consuming application and the adapter's declared core dependency predates the verification APIs it uses. The verifier supports `CGO_ENABLED=0`. [Host build and upgrade instructions](PORTING.md)

## Integration

Import `github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10` as `probabilistic`. Add the exported key to the host’s existing store map before mounting it.

```go
keys[probabilistic.ModuleName] = probabilistic.SharedStoreKey
app.MountKVStores(keys)
```

At genesis this creates the shared store. For first installation on a running chain, schedule a host upgrade and include `probabilistic.ModuleName` in `storetypes.StoreUpgrades.Added` for that plan. Configure `UpgradeStoreLoader` for the plan height before the new binary loads the existing database. Later upgrades reuse the store. [First-install upgrade example](../../tests/injective-probabilistic-lifecycle/devnet-upgrade/cardano_rehearsal.go)

Register the protobuf types with the host’s interface registry. Use the same light client for the IBC route and the app module so both have the host codec and store provider.

```go
probabilistic.RegisterInterfaces(interfaceRegistry)
keeper := app.IBCKeeper.ClientKeeper
lightClient := probabilistic.NewLightClientModule(appCodec, keeper.GetStoreProvider())
keeper.AddRoute(probabilistic.ModuleName, &lightClient)
cardano := probabilistic.NewAppModule(lightClient).WithGenesisStores(app.GetKey("ibc"), func() storetypes.Iterator {
	return app.CommitMultiStore().GetCommitKVStore(probabilistic.SharedStoreKey).Iterator(nil, nil)
})
```

Include `cardano` in the host’s `module.NewManager(...)` before it calls `RegisterServices`. If the host builds its basic manager separately, include `probabilistic.AppModuleBasic{}` there for the default genesis state. Put `probabilistic.ModuleName` after IBC in `SetOrderInitGenesis` so restore can check the clients’ snapshot references. Include it in `SetOrderExportGenesis`. The IBC client allowlist must include `08-cardano-probabilistic` for `MsgCreateClient` to succeed.

## Commitment Paths

Membership and non-membership verification accept only a two-component
Merkle path: `["ibc", "<IBC object key>"]`, with a nonempty object key.
The `ibc` namespace matches Cardano's on-chain `default_merkle_prefix` in
`ics-024-host-requirements/connection_keys.ak`; it is not configurable.
Paths with missing, different, or extra prefix components are rejected.

After validating the full path, the adapter removes the namespace because
`ibc_state_root` commits directly to object keys. Consensus-state keys retain
the existing translation from `consensusStates/<revisionNumber>-<revisionHeight>`
to Cardano's `consensusStates/<revisionHeight>` format.

## Certified stake

Every epoch requires Mithril-certified stake before updates or proofs can use it. Missing certificates leave the epoch pending. Elapsed time and host downtime never authenticate stake. No global ante handler or block hook is installed. See `PORTING.md` for the coordinated binary upgrade and existing-client requirements.
