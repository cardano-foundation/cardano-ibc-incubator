package hybrid

import (
	"fmt"
	"testing"
	"time"

	abci "github.com/cometbft/cometbft/abci/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	"github.com/stretchr/testify/require"
)

func (h *host) prepared() {
	h.certificate()
	h.update(h.t, "stake", &wt.ClientMessage{Data: h.f.Stake})
}

func (h *host) message(data []byte) *ct.MsgUpdateClient {
	m, err := ct.NewMsgUpdateClient(h.id, &wt.ClientMessage{Data: data}, h.f.Address)
	require.NoError(h.t, err)
	return m
}

func TestLimits(t *testing.T) {
	for _, test := range []struct {
		name       string
		pools, end int
		data       func(f fixture) []byte
	}{
		{"body", 5376, 1, func(f fixture) []byte { return f.Full[0] }},
		{"four", 5376, 4, func(f fixture) []byte { return f.Full[1] }},
		{"seven", 5376, 7, func(f fixture) []byte { return f.Full[2] }},
		{"oversize", 5376, 0, func(f fixture) []byte { return f.Full[3] }},
		{"depth", 12, 1, func(f fixture) []byte { return f.Depth }},
		{"width", 12, 97, func(f fixture) []byte { return f.Wide }},
		{"badLast", 5376, 0, func(f fixture) []byte { return f.Invalid }},
	} {
		t.Run(test.name, func(t *testing.T) {
			h := setup(t, test.pools, true, false)
			h.prepared()
			if test.pools == 12 {
				h.now = h.now.Add(24 * time.Hour)
				h.block()
			}
			msg := h.message(test.data(h.f))
			raw := h.sign(maxGas, msg)
			before := h.client()
			start := time.Now()
			info, _, err := h.Simulate(raw)
			elapsed := time.Since(start)
			fmt.Printf("SIM %s gas=%d error=%.140v\n", test.name, info.GasUsed, err)
			require.Equal(t, before, h.client())
			start = time.Now()
			check, e := h.CheckTx(&abci.CheckTxRequest{Tx: raw, Type: abci.CHECK_TX_TYPE_CHECK})
			require.NoError(t, e)
			checkTime := time.Since(start)
			fmt.Printf("CHECK %s code=%d log=%.160s\n", test.name, check.Code, check.Log)
			// Measure execution independently even for a transaction rejected by
			// local admission. It is never labelled as a successful proposal.
			if check.Code == 0 {
				h.propose([][]byte{raw})
			}
			start = time.Now()
			result := h.block(raw).TxResults[0]
			commit := time.Since(start)
			fmt.Printf("LIMIT %s\n", enc(t, map[string]any{"name": test.name, "pools": test.pools, "bytes": len(raw), "simulationUS": elapsed.Microseconds(), "checkUS": checkTime.Microseconds(), "commitUS": commit.Microseconds(), "gas": result.GasUsed, "code": result.Code, "check": check.Code}))
			if test.end == 0 {
				require.Error(t, err)
				require.NotZero(t, check.Code)
				if test.name == "badLast" {
					require.ErrorContains(t, err, "native verification rejected")
					require.Contains(t, check.Log, "native verification rejected")
				} else {
					require.ErrorContains(t, err, "oversize operation")
					require.Contains(t, check.Log, "oversize operation")
				}
				require.NotZero(t, result.Code)
				require.Equal(t, before, h.client())
				return
			}
			require.NoError(t, err)
			require.Zero(t, check.Code, check.Log)
			require.Zero(t, result.Code, result.Log)
			require.Equal(t, ct.NewHeight(0, uint64(100+test.end)), h.client().GetLatestHeight())
		})
	}
}
