package contract

import storetypes "cosmossdk.io/store/types"

func rollback(store storetypes.CommitMultiStore) { // want "unapproved interface capability: RollbackToVersion"
	_ = store.RollbackToVersion(1)
}

func importedReader(store storetypes.ReaderAlias) []byte { return store.Get(nil) }

func callbackSlice(hooks []func(int) int)           {} // want "unapproved callback capability"
func approvedCallbacks(hooks []func([]byte) []byte) {}
