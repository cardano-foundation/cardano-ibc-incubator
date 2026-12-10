# Porting Notes

## Current Target

The extracted module currently targets Cosmos SDK `v0.53.3` and `ibc-go/v10.2.0`. It uses the `ibc-go/v10` light-client module route:

```go
clientKeeper.AddRoute(probabilistic.ModuleName, &probabilisticLightClientModule)
```

and implements `exported.LightClientModule`.

## Other Cosmos SDK v10 Targets

Cosmos SDK chains must compile and register custom IBC light clients in the chain binary. A relayer cannot dynamically install this module on a running chain.

This document assumes the target chain uses `ibc-go/v10`. The exact port still depends on the target chain's Cosmos SDK, CometBFT, Go, and any fork-specific replacements.

## Expected Porting Work

1. Identify the target chain's Cosmos SDK, `ibc-go/v10`, CometBFT, Go, and module replacement versions.
2. Create a compatibility branch or module variant for that dependency set.
3. Keep the protobuf package and type URLs aligned with `/ibc.lightclients.probabilistic.v1.*`.
4. Wire the app by registering the concrete types with the interface registry and adding the probabilistic light client app module in the target chain's module list, following the local light-client module shape used by that chain.
5. Ensure the IBC client params allow `08-cardano-probabilistic`; on restricted networks this requires governance or genesis/config changes in addition to the binary change.
6. For first installation on a running chain, follow the [store upgrade instructions](README.md#integration) and create clients after the upgrade commits. Before installation, nodes reject `/ibc.lightclients.probabilistic.v1.ClientState` as an unresolved type URL. For a compatible update to an existing installation, keep the original client IDs and stores.

## Existing-Client Software Upgrades

A compatible host binary replacement uses the original client stores and keeps
connections, channels, escrow and voucher identities. This requires stable
client/type identities, safe historical-state decoding and defined verifier-rule
activation. Test the exact old/new artifacts and apply any required host app
migration before normal operation.

First installation, compatible software upgrades, substitute-client recovery,
standard IBC `MsgUpgradeClient`, and incompatible client/state migrations are
separate operations. Standard IBC upgrade verification remains unsupported;
that does not prevent compatible host software upgrades. Compatibility policy
and external tests alone do not require publishing a new light-client module.

## Temporal State Compatibility

Only snapshot storage version `2` is supported. The `storage_version` field is a format marker and is not a mode selector. Version `0` records are rejected. There is no automatic migration path from inline records. Such deployments need a separately audited host migration or new clients and routes.

Each partner chain can choose either supported Mithril verifier and should use the same one across its validators. Both `CGO_ENABLED=0` and `CGO_ENABLED=1` use `gnark-crypto` by default. Building with `CGO_ENABLED=1` and `-tags=mithril_blst` selects `blst`. BLS point decoding speed can vary between the two libraries, but both use the same gas schedule.

Choose the build that fits your chain’s existing dependencies. For example, a chain that already uses `gnark-crypto` and builds without cgo can keep `CGO_ENABLED=0` and use the default verifier without adding a C toolchain or `blst`.

For distributed amd64 binaries built with blst use `CGO_CFLAGS="-O2 -D__BLST_PORTABLE__"`. Set `GOAMD64=v1` and avoid CPU-specific compiler flags such as `-march=native`. These settings belong to the host build. Importing the light-client module cannot set C compiler flags for its BLST dependency.

For blst builds, run `bash scripts/ci/check-blst-portability.sh` from the incubator checkout on Linux with Go, a C compiler and `qemu-user`. It requires a non-portable control to fail at BLST startup without ADX, then checks portable signature verification and mainnet certificates with and without ADX. Our Gateway publication job also tests the exact preparation binary extracted from the built image. Partner releases must separately test their actual host binary, for example `qemu-x86_64 -cpu Nehalem ./injectived version` with its runtime libraries available, and retain the tested artifact hash. Passing the module tests does not certify an externally built Injective binary.

Use ordinary Hermes creation. Gateway obtains operator-trusted initial context from the configured Cardano node and history providers at or after creation of the instance's HostState UTxO. Its bundled `prepare-client` executable produces the small creation records and bounded imports. Hermes submits and resumes those imports automatically. No operator bootstrap file is required. Keep the Gateway initialization cache volume across restarts. Full collections remain preparation inputs and cannot be installed in runtime `ClientState` or `ConsensusState` records.

Clients must set a positive `max_clock_drift` and authenticate `latest_checkpoint_slot` and `latest_checkpoint_timestamp` at their checkpoint. There is no consensus-timestamp fallback for a missing cursor. The host must mount `SharedStoreKey` and register the module's genesis export/import handlers. These preserve the authenticated snapshot objects as well as the IBC client metadata.

The shared store lets a recovered client reuse verified data without copying it. At 4,000 pools, [local measurements](../../docs/probabilistic-bounded-verification.md) put sharing at about 102,000 storage gas versus 142 million for copying with reference tracking, excluding the rest of recovery.

Upgrading to `v1.0.0` of the ibc-go v10 adapter requires a coordinated host binary upgrade. Remove the old host-continuity installer from the application. The client verifies Mithril certification before an epoch's stake table can authorize an update or proof.

On upgrade, a retained stake table that an earlier binary accepted without certification blocks proof use until the client receives a matching certificate. A conflicting certificate freezes the client. If the historical certificates are unavailable, recovery requires an authorized, certified substitute. Pending recoveries created under the old policy may need fresh authorization.

Verification sessions expire using host block time. A halt longer than their remaining lifetime requires restarting the upload. No host-wide observation clock is maintained.
