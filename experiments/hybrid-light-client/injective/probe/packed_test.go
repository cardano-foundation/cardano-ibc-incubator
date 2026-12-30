package hybrid

import (
	"crypto/sha256"
	"fmt"
	"math"
	"testing"
	"time"

	abci "github.com/cometbft/cometbft/abci/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	"github.com/stretchr/testify/require"
)

func (h *host) propose(txs [][]byte) (int64, int64) {
	t := h.t
	height := h.LastBlockHeight() + 1
	next := h.now.Add(time.Second)
	start := time.Now()
	a, e := h.PrepareProposal(&abci.PrepareProposalRequest{Height: height, MaxTxBytes: maxBlockBytes - 8192, Time: next, ProposerAddress: h.val.Address})
	prepare := time.Since(start).Microseconds()
	require.NoError(t, e)
	require.Len(t, a.Txs, len(txs))
	for i, tx := range txs {
		require.Equal(t, sha256.Sum256(tx), sha256.Sum256(a.Txs[i]))
	}
	hash := sha256.Sum256([]byte(fmt.Sprint("inj-1412-", height)))
	start = time.Now()
	b, e := h.ProcessProposal(&abci.ProcessProposalRequest{Height: height, Time: next, Txs: a.Txs, Hash: hash[:], ProposerAddress: h.val.Address})
	process := time.Since(start).Microseconds()
	require.NoError(t, e)
	require.Equal(t, abci.PROCESS_PROPOSAL_STATUS_ACCEPT, b.Status)
	return prepare, process
}

func TestMainnet(t *testing.T) {
	h := setup(t, 2671, true, false)
	require.Equal(t, ct.NewHeight(0, h.f.Height), h.client().GetLatestHeight())
	h.certificate()
}

// Clone the same settled checkpoint into independent client IDs. Each
// signed transaction must advance its own store in the measured block.
func TestPacked(t *testing.T) {
	h := setup(t, 5376, true, false)
	h.certificate()
	h.update(t, "stake", &wt.ClientMessage{Data: h.f.Stake})
	for _, op := range []struct {
		name string
		i    int
	}{{"epoch", 0}, {"one", 2}} {
		if op.i == 2 {
			h.observe(t, 1, 2, 1, "empty")
		}
		msg := func(id string) *ct.MsgUpdateClient {
			m, e := ct.NewMsgUpdateClient(id, &wt.ClientMessage{Data: h.f.Obs[op.i]}, h.f.Address)
			require.NoError(t, e)
			return m
		}
		info, _, e := h.Simulate(h.sign(maxGas, msg(h.id)))
		require.NoError(t, e)
		gas := uint64(math.Ceil(float64(info.GasUsed) * 1.8))
		require.LessOrEqual(t, gas, uint64(maxGas))
		n := int(blockGas / gas)
		ctx := h.context()
		ck := h.IBCKeeper.ClientKeeper
		ids := []string{h.id}
		for len(ids) < n {
			id := ck.GenerateClientIdentifier(ctx, wt.Wasm)
			ids = append(ids, id)
			dst := ck.ClientStore(ctx, id)
			it := ck.ClientStore(ctx, h.id).Iterator(nil, nil)
			for ; it.Valid(); it.Next() {
				dst.Set(it.Key(), it.Value())
			}
			require.NoError(t, it.Close())
		}
		h.block()
		var txs [][]byte
		var size int
		for i, id := range ids {
			tx := h.signAt(uint64(i), gas, msg(id))
			txs = append(txs, tx)
			size += len(tx)
		}
		require.Less(t, size, maxBlockBytes)
		balance := h.balance("inj")
		start := time.Now()
		for _, tx := range txs {
			check, e := h.CheckTx(&abci.CheckTxRequest{Tx: tx, Type: abci.CHECK_TX_TYPE_CHECK})
			require.NoError(t, e)
			require.Zerof(t, check.Code, "packed %s", check.Log)
		}
		checkUS := time.Since(start).Microseconds()
		prepareUS, processUS := h.propose(txs)
		start = time.Now()
		res := h.block(txs...)
		elapsed := time.Since(start).Microseconds()
		require.Len(t, res.TxResults, n)
		var total int64
		for i, r := range res.TxResults {
			require.Zero(t, r.Code, r.Log)
			total += r.GasUsed
			client, ok := ck.GetClientState(h.context(), ids[i])
			require.True(t, ok)
			require.Equal(t, ct.NewHeight(0, uint64(101+op.i)), client.GetLatestHeight())
		}
		h.checkpoint(op.i + 1)
		require.Equal(t, int64(n)*int64(gas)*price, balance.Sub(h.balance("inj")).Int64())
		fmt.Printf("PACKED %s\n", enc(t, map[string]any{
			"name": op.name, "count": n, "size": size, "wanted": gas * uint64(n), "gas": total,
			"checkUS": checkUS, "prepareUS": prepareUS, "processUS": processUS, "commitUS": elapsed,
		}))
	}
}
