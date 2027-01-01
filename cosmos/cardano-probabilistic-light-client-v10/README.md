# Cardano Probabilistic Light Client

This standalone Go module integrates the Cardano probabilistic IBC light client into a Cosmos chain using `ibc-go/v10`. To install it, [pin the Go modules](#test-v100) and [register the adapter](#integration). For a chain that already runs the client, see [upgrading the host binary](#upgrading-the-host-binary).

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

The ibc-go v10 adapter and shared core are both targeting `v1.0.0`, which requires Mithril-certified stake for every epoch. Until those tags are published, test this storage version `3` candidate from your chain application's Go module with Go 1.26.11.

```sh
GOWORK=off go get \
  github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10@215c50ec5d99 \
  github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core@215c50ec5d99
```

Pin both modules. At this revision the adapter builds inside the repository through a local `replace` directive. Go ignores that directive in a consuming application and the adapter's declared core dependency predates the verification APIs it uses.

For a fork, check the host’s Cosmos SDK, ibc-go, CometBFT and Go versions and any module replacements. If they require a different adapter build, preserve the protobuf package and type URLs listed above.

[Mithril build flags and portability checks](../cardano-probabilistic-light-client-core/README.md#build-the-mithril-verifier)

## Integration

Compile the adapter into the host binary and register it before asking a relayer to create a client. Import `github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10` as `probabilistic`. Add the exported key to the host’s existing store map before mounting it.

```go
keys[probabilistic.ModuleName] = probabilistic.SharedStoreKey
app.MountKVStores(keys)
```

At genesis this creates the shared store. For first installation on a running chain, schedule a host upgrade and include `probabilistic.ModuleName` in `storetypes.StoreUpgrades.Added` for that plan. Configure `UpgradeStoreLoader` for the plan height before the new binary loads the existing database. Create clients after the upgrade commits so the host can resolve `/ibc.lightclients.probabilistic.v1.ClientState`. Only add the store once. [First-install upgrade example](../../tests/injective-probabilistic-lifecycle/devnet-upgrade/cardano_rehearsal.go)

Register the protobuf types with the host’s interface registry. The adapter implements `exported.LightClientModule`. Use the same light client for the IBC route and the app module so both have the host codec and store provider.

```go
probabilistic.RegisterInterfaces(interfaceRegistry)
keeper := app.IBCKeeper.ClientKeeper
lightClient := probabilistic.NewLightClientModule(appCodec, keeper.GetStoreProvider())
keeper.AddRoute(probabilistic.ModuleName, &lightClient)

// We need WithGenesisStores because the Cosmos SDK's cached iterator can
// hide a failed read during genesis export. We compare every exported record
// against the underlying Cardano store and reject genesis on restore if an
// IBC client references a missing checkpoint or packet snapshot.
cardano := probabilistic.NewAppModule(lightClient).WithGenesisStores(app.GetKey("ibc"), func() storetypes.Iterator {
	return app.CommitMultiStore().GetCommitKVStore(probabilistic.SharedStoreKey).Iterator(nil, nil)
})
```

Include `cardano` in the host’s `module.NewManager(...)` before it calls `RegisterServices`. If the host builds its basic manager separately, include `probabilistic.AppModuleBasic{}` there for the default genesis state. Put `probabilistic.ModuleName` after IBC in `SetOrderInitGenesis` so restore can check the clients’ snapshot references. Include it in `SetOrderExportGenesis`.

The IBC client allowlist must include `08-cardano-probabilistic` for `MsgCreateClient` to succeed. On restricted chains this may require a governance or genesis configuration change. [Create a client with Hermes](../cardano-probabilistic-light-client-core/README.md#create-a-client)

## Upgrading the host binary

To [migrate version 2 clients in place](../cardano-probabilistic-light-client-core/README.md#upgrade-an-existing-client), keep both stores mounted and wire `WithGenesisStores` as above. Call `ModuleManager.RunMigrations` with the persisted module versions in the host upgrade handler. The adapter registers the step from `2` to `3`. Simply restarting with the new binary leaves the clients unusable.

For a compatible version `3` restart, retain the existing client ID and mounted stores. Keep the genesis export and import handlers so a restored chain retains its authenticated snapshots and IBC client metadata.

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

Every epoch requires Mithril-certified stake before updates or proofs can use it. Missing certificates leave the epoch pending. Elapsed time and host downtime never authenticate stake.
