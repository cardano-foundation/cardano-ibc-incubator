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
github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v8
```

This module targets:

```text
github.com/cosmos/cosmos-sdk v0.50.14
github.com/cosmos/ibc-go/v8 v8.7.0
```

For `ibc-go/v10` chains, use the sibling module at `cosmos/cardano-probabilistic-light-client-v10`.

The state machine lives in `cosmos/cardano-probabilistic-light-client-core/state`. This module keeps the `ibc-go/v8` interfaces, registered protobufs, codecs, proof-value conversions, and events. Put changes to verification, checkpoints, time rules, or recovery in the shared core. See the [core README](../cardano-probabilistic-light-client-core/README.md) for regeneration and testing instructions.

## Test v1.0.0

The ibc-go v8 adapter and shared core are both targeting `v1.0.0`, which requires Mithril-certified stake for every epoch. Until those tags are published, test the reviewed revision from your chain application's Go module with Go 1.26.11.

```sh
GOWORK=off go get \
  github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v8@1ce39ef47cf5 \
  github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core@1ce39ef47cf5
```

Pin both modules. At this revision the adapter builds inside the repository through a local `replace` directive. Go ignores that directive in a consuming application and the adapter's declared core dependency predates the verification APIs it uses. Build the host with cgo enabled. [Host build and upgrade instructions](PORTING.md)

## Integration

For an `ibc-go/v8` app, import the module and register its app module alongside the other IBC light-client modules:

```go
import (
	probabilistic "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v8"
)

moduleBasics := module.NewBasicManager(
	tendermint.AppModuleBasic{},
	probabilistic.AppModuleBasic{},
)

app.mm = module.NewManager(
	tendermint.NewAppModule(),
	probabilistic.NewAppModule(),
)
```

Exact wiring varies by chain, but the app must register the concrete client types in its interface registry. `AppModuleBasic.RegisterInterfaces` calls `RegisterInterfaces`, so registering the app module basic is the usual path.

The chain's IBC client params must allow `08-cardano-probabilistic`. If the params are restricted to only `06-solomachine` and `07-tendermint`, `MsgCreateClient` will still fail even if the Go code is compiled into the binary.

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
