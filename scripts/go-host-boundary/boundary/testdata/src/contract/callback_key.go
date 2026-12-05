package contract

import storetypes "cosmossdk.io/store/types"

func callbackKey(hooks map[*storetypes.Hook]int) {} // want "unapproved callback capability"
