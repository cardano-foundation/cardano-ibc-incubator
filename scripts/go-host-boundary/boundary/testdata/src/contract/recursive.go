package contract

import storetypes "cosmossdk.io/store/types"

type Recursive struct { // want "unapproved callback capability"
	Next *Recursive
	Hook []storetypes.Hook
}
