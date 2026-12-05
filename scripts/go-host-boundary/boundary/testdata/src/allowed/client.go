package allowed

import sdk "github.com/cosmos/cosmos-sdk/types"

type Store interface{ Get([]byte) []byte }

func Verify(ctx sdk.Context, store Store) []byte { return store.Get([]byte("own-state")) }
