package contract

import storetypes "cosmossdk.io/store/types"

func callbackChannel(hooks chan storetypes.Hook) {} // want "unapproved callback capability"
