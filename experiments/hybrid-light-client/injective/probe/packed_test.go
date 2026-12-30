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

// Clone a settled client so repeated work in a block is independent.
// Include the first instance in the measured block, not the setup costs.
func (h *host) cloneClient(source string) string {
	ctx := h.context()
	ck := h.IBCKeeper.ClientKeeper
	id := ck.GenerateClientIdentifier(ctx, wt.Wasm)
	dst := ck.ClientStore(ctx, id)
	it := ck.ClientStore(ctx, source).Iterator(nil, nil)
	for ; it.Valid(); it.Next() {
		dst.Set(it.Key(), it.Value())
	}
	require.NoError(h.t, it.Close())
	return id
}

type work struct {
	source      string
	observation int
}

func (h *host) pack(name string, margin float64, jobs ...work) {
	t := h.t
	msg := func(id string, i int) *ct.MsgUpdateClient {
		m, err := ct.NewMsgUpdateClient(id, &wt.ClientMessage{Data: h.f.Obs[i]}, h.f.Address)
		require.NoError(t, err)
		return m
	}
	gas := make([]uint64, len(jobs))
	var cycle uint64
	for i, op := range jobs {
		info, _, e := h.Simulate(h.sign(maxGas, msg(op.source, op.observation)))
		require.NoError(t, e)
		gas[i] = uint64(math.Ceil(float64(info.GasUsed) * margin))
		require.LessOrEqual(t, gas[i], uint64(maxGas))
		cycle += gas[i]
	}
	repeats := int(blockGas / cycle)
	require.Positive(t, repeats)
	n := repeats * len(jobs)
	ids := make([]string, n)
	for i := range ids {
		source := jobs[i%len(jobs)].source
		ids[i] = source
		if i >= len(jobs) {
			ids[i] = h.cloneClient(source)
		}
	}
	h.block()
	var txs [][]byte
	var size int
	for i, id := range ids {
		j := i % len(jobs)
		tx := h.signAt(uint64(i), gas[j], msg(id, jobs[j].observation))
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
		client, ok := h.IBCKeeper.ClientKeeper.GetClientState(h.context(), ids[i])
		require.True(t, ok)
		require.Equal(t, ct.NewHeight(0, uint64(101+jobs[i%len(jobs)].observation)), client.GetLatestHeight())
	}
	wanted := cycle * uint64(repeats)
	require.Equal(t, int64(wanted)*price, balance.Sub(h.balance("inj")).Int64())
	fmt.Printf("PACKED %s\n", enc(t, map[string]any{
		"name": name, "count": n, "size": size, "wanted": wanted, "gas": total,
		"checkUS": checkUS, "prepareUS": prepareUS, "processUS": processUS, "commitUS": elapsed,
	}))
}

func TestPacked(t *testing.T) {
	h := setup(t, 5376, true, false)
	h.prepared()
	tight, mixed := h.cloneClient(h.id), h.cloneClient(h.id)
	h.pack("epoch", 1.8, work{h.id, 0})
	h.checkpoint(1)
	h.observe(t, 1, 2, 1, "empty")
	regular := h.cloneClient(h.id)
	h.pack("one", 1.8, work{h.id, 2})
	h.checkpoint(3)
	// A relayer can request much less than 1.8x. Measure the denser
	// case separately without altering the fee comparison.
	h.pack("tight", 1.05, work{tight, 0})
	h.pack("mixed", 1.05, work{mixed, 0}, work{regular, 2})
}
