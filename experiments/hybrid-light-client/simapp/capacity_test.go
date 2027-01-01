package simapp

import (
	"fmt"
	"testing"

	"cosmossdk.io/store/types"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/stretchr/testify/require"
)

// Measure separate keeper calls. This covers registry size, not the cost of
// admission, a worst-case block or a simultaneous change to every VRF binding.
func TestCapacity(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	for _, size := range []int{12, 2500, 5376} {
		t.Run(fmt.Sprintf("%d-pools", size), func(t *testing.T) {
			f := chainWithPools(t, size)
			h := f.history(t, nil, 12, 1)
			a.ctx = a.ctx.WithGasMeter(types.NewGasMeter(state.MaxVerificationWorkGas))
			require.Less(t, len(f.initial), 900000)
			id := a.create(t, code, 100, f.initial, make([]byte, 32))
			t.Logf("create %d bytes, %d gas", len(f.initial), a.ctx.GasMeter().GasConsumed())
			for _, step := range []struct {
				name string
				data []byte
			}{
				{"certificate", certMsg(t, f.cert)}, {"stake", f.stake},
				{"cross epoch", h.observe(t, 0, 6)}, {"continue", h.observe(t, 6, 7)},
			} {
				ctx, commit := a.trial()
				require.NoError(t, a.clients.UpdateClient(ctx, id, &wt.ClientMessage{Data: step.data}))
				commit()
				t.Logf("%s %d bytes, %d gas", step.name, len(step.data), ctx.GasMeter().GasConsumed())
			}
			require.Equal(t, ct.NewHeight(0, 107), a.client(t, id).LatestHeight)
		})
	}
}
