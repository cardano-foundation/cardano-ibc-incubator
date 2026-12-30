package simapp

import (
	"bytes"
	"testing"

	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	"github.com/stretchr/testify/require"
)

// Full blocks force an exhaustive read. Compact openings without pool
// witnesses should publish the same checkpoint and retain the same history.
func TestSelectiveRegistryMatchesFullReplay(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	f := chainWithPools(t, 2500)
	raw := f.history(t, nil, 12, 1)
	compact := history{headers: raw.headers}
	for _, block := range raw.blocks {
		b, err := core.EncodeBlockOpening(block)
		require.NoError(t, err)
		compact.blocks = append(compact.blocks, b)
	}
	create := func() string {
		id := a.create(t, code, 100, f.initial, make([]byte, 32))
		f.install(t, a, id)
		return id
	}
	full, partial := create(), create()
	compare := func() {
		t.Helper()
		left := a.clients.ClientStore(a.ctx, full).Iterator(nil, nil)
		right := a.clients.ClientStore(a.ctx, partial).Iterator(nil, nil)
		defer left.Close()
		defer right.Close()
		for left.Valid() {
			require.True(t, right.Valid())
			require.Equal(t, left.Key(), right.Key())
			require.True(t, bytes.Equal(left.Value(), right.Value()), "different stored value at %s", left.Key())
			left.Next()
			right.Next()
		}
		require.False(t, right.Valid())
	}
	update := func(id string, data []byte) uint64 {
		t.Helper()
		ctx, commit := a.trial()
		require.NoError(t, a.clients.UpdateClient(ctx, id, &wt.ClientMessage{Data: data}))
		commit()
		return ctx.GasMeter().GasConsumed()
	}
	// First only descendants cross the boundary. The second update commits
	// the new epoch. The next two compact updates can read selected pages.
	for _, step := range [][2]int{{0, 1}, {1, 6}, {6, 7}, {7, 8}} {
		start, end := step[0], step[1]
		if start == 6 {
			bad := bytes.Clone(compact.headers[end])
			bad[len(bad)-1] ^= 1
			corrupted := history{blocks: compact.blocks, headers: append([][]byte(nil), compact.headers...)}
			corrupted.headers[end] = bad
			require.Error(t, a.update(partial, corrupted.observe(t, start, end)))
			compare()
		}
		rawGas := update(full, raw.observe(t, start, end))
		compactGas := update(partial, compact.observe(t, start, end))
		if start >= 6 {
			require.Less(t, compactGas, rawGas)
		}
		require.Equal(t, 24+end-start, a.stats.Queries)
		compare()
	}
}
