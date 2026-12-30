package hybrid

import (
	"crypto/sha256"
	"fmt"
	"testing"

	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	client "github.com/cosmos/ibc-go/v8/modules/core/02-client"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	"github.com/cosmos/ibc-go/v8/modules/core/exported"
	"github.com/stretchr/testify/require"
)

func TestRoundtrip(t *testing.T) {
	for _, n := range []int{12, 5376} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			h := setup(t, n, true, false)
			h.certificate()
			h.update(t, "stake", &wt.ClientMessage{Data: h.f.Stake})
			for i, v := range [][2]int{{0, 1}, {1, 2}, {2, 3}, {3, 7}, {7, 8}} {
				h.observe(t, v[0], v[1], i, "observation")
			}
			h.checkpoint(8)
			h.roundtrip(108)
		})
	}
}

func (h *host) roundtrip(height uint64) {
	t := h.t
	ck := h.IBCKeeper.ClientKeeper
	ctx, _ := h.context().CacheContext()
	state := client.ExportGenesis(ctx, ck)
	raw, e := h.AppCodec().MarshalJSON(&state)
	require.NoError(t, e)
	var reloaded ct.GenesisState
	require.NoError(t, h.AppCodec().UnmarshalJSON(raw, &reloaded))
	require.NoError(t, reloaded.Validate())
	store := ck.ClientStore(ctx, h.id)
	scan := func() map[string][32]byte {
		m := map[string][32]byte{}
		it := store.Iterator(nil, nil)
		for ; it.Valid(); it.Next() {
			m[string(it.Key())] = sha256.Sum256(it.Value())
		}
		require.NoError(t, it.Close())
		return m
	}
	prior := scan()
	for k := range prior {
		store.Delete([]byte(k))
	}
	require.Empty(t, scan())
	client.InitGenesis(ctx, ck, reloaded)
	after := scan()
	require.Len(t, after, len(prior))
	for k, v := range prior {
		require.Equal(t, v, after[k], k)
	}
	cs, ok := ck.GetClientState(ctx, h.id)
	require.True(t, ok)
	require.Equal(t, exported.Active, ck.GetClientStatus(ctx, cs, h.id))
	require.Equal(t, ct.NewHeight(0, height), cs.GetLatestHeight())
	fmt.Printf("RESTORED pools=%d bytes=%d records=%d\n", h.f.Size, len(raw), len(prior))
}
