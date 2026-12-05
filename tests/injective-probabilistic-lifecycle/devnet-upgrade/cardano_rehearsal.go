// This file is copied into the pinned Injective devnet app for the upgrade rehearsal.
package app

import (
	storetypes "cosmossdk.io/store/types"

	cardanoprobabilistic "github.com/InjectiveLabs/injective-core/injective-chain/modules/cardano-probabilistic-light-client"
)

func init() {
	// Injective registers these plans with its ordinary SDK upgrade keeper.
	// Only the first scenario adds a store to the existing multistore.
	const install = "cardano-rehearsal-install"
	const upgrade = "cardano-rehearsal-upgrade"
	upgradeNames = append(upgradeNames, install, upgrade)
	upgradeSteps[install] = NoSteps
	upgradeSteps[upgrade] = NoSteps
	storeUpgrades[install] = storetypes.StoreUpgrades{Added: []string{cardanoprobabilistic.ModuleName}}
	storeUpgrades[upgrade] = NoStoreUpgrades()
}
