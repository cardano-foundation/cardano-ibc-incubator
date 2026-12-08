package contract

import storetypes "cosmossdk.io/store/types"

func callbackMap(hooks map[string][]*storetypes.Hook) {} // want "unapproved callback capability"
