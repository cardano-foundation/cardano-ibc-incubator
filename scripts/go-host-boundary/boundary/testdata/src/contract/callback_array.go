package contract

import storetypes "cosmossdk.io/store/types"

func callbackArray(hooks [2]storetypes.Hook) {} // want "unapproved callback capability"
