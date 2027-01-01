package hybrid

import (
	"fmt"
	"math"
	"os"
	"testing"
	"time"

	abci "github.com/cometbft/cometbft/abci/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	transfer "github.com/cosmos/ibc-go/v8/modules/apps/transfer/types"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	ch "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"
)

// Both children work against committed state. The IBC ante handler
// advances its own copy of the client as soon as it admits the first.
func TestCompeting(t *testing.T) {
	h := setup(t, 12, true, false)
	h.prepared()
	first := h.sign(15_000_000, h.message(h.f.Obs[0]))
	second := h.signAt(1, 15_000_000, h.message(h.f.AckUpdate))
	_, _, err := h.Simulate(h.sign(15_000_000, h.message(h.f.AckUpdate)))
	require.NoError(t, err)
	check, err := h.CheckTx(&abci.CheckTxRequest{Tx: first, Type: abci.CHECK_TX_TYPE_CHECK})
	require.NoError(t, err)
	require.Zero(t, check.Code, check.Log)
	stale := func() {
		res, err := h.CheckTx(&abci.CheckTxRequest{Tx: second, Type: abci.CHECK_TX_TYPE_CHECK})
		require.NoError(t, err)
		require.NotZero(t, res.Code)
		require.Contains(t, res.Log, "unexpected height or slot")
	}
	stale()
	require.Equal(t, ct.NewHeight(0, 100), h.client().GetLatestHeight())
	h.propose([][]byte{first})
	r := h.block(first).TxResults[0]
	require.Zero(t, r.Code, r.Log)
	stale()
	h.checkpoint(1)
	h.observe(t, 1, 2, 1, "next")
	h.checkpoint(2)
}

// Queue all transactions before the next block, using consecutive
// sequences from the same funded account. Fees include the 1.8x margin.
func (h *host) burst(label string, msgs []sdk.Msg) {
	t := h.t
	var txs [][]byte
	var wanted, peak uint64
	size := 0
	before := h.balance("inj")
	for i, m := range msgs {
		info, _, e := h.Simulate(h.sign(maxGas, m))
		require.NoError(t, e)
		gas := uint64(math.Ceil(1.8 * float64(info.GasUsed)))
		require.LessOrEqual(t, gas, uint64(maxGas))
		tx := h.signAt(uint64(i), gas, m)
		wanted += gas
		peak = max(peak, gas)
		size += len(tx)
		txs = append(txs, tx)
	}
	require.Less(t, wanted, uint64(blockGas))
	require.Less(t, size, maxBlockBytes)
	start := time.Now()
	for _, tx := range txs {
		r, e := h.CheckTx(&abci.CheckTxRequest{Tx: tx, Type: abci.CHECK_TX_TYPE_CHECK})
		require.NoError(t, e)
		require.Zero(t, r.Code, r.Log)
	}
	check := time.Since(start)
	h.propose(txs)
	start = time.Now()
	res := h.block(txs...)
	commit := time.Since(start)
	require.Len(t, res.TxResults, len(msgs))
	var gas int64
	for _, r := range res.TxResults {
		require.Zero(t, r.Code, r.Log)
		gas += r.GasUsed
	}
	fee := before.Sub(h.balance("inj"))
	require.Equal(t, int64(wanted)*price, fee.Int64())
	fmt.Printf("BURST %s\n", enc(t, map[string]any{"case": t.Name(), "name": label, "count": len(txs), "bytes": size, "gas": gas, "wanted": wanted, "peak": peak, "fee": fee.String(), "checkUS": check.Microseconds(), "commitUS": commit.Microseconds()}))
}

func TestTraffic(t *testing.T) {
	for _, backend := range []string{"hybrid", "native"} {
		t.Run(backend, func(t *testing.T) {
			h := setup(t, 10, backend == "hybrid", false)
			var recv ch.Packet
			require.NoError(t, recv.Unmarshal(h.f.Recv))
			height := ct.NewHeight(0, 101)
			ack := []byte(`{"result":"AQ=="}`)
			data := transfer.NewFungibleTokenPacketData("stake", "100", h.f.Address, "cardano-recipient", "")
			var sends, claims []sdk.Msg
			for i := uint64(1); i <= 10; i++ {
				r := recv
				r.Sequence = i
				out := ch.NewPacket(data.GetBytes(), i, "transfer", "channel-0", "transfer", "channel-0", ct.ZeroHeight(), r.TimeoutTimestamp)
				suffix := fmt.Sprintf("/ports/transfer/channels/channel-0/sequences/%d", i)
				sends = append(sends, transfer.NewMsgTransfer("transfer", "channel-0", sdk.NewInt64Coin("stake", 100), h.f.Address, "cardano-recipient", ct.ZeroHeight(), r.TimeoutTimestamp, ""))
				receive := ch.NewMsgRecvPacket(r, h.f.Traffic["commitments"+suffix], height, h.f.Address)
				acknowledgment := ch.NewMsgAcknowledgement(out, ack, h.f.Traffic["acks"+suffix], height, h.f.Address)
				if os.Getenv("HYBRID_HERMES") != "" {
					// Send the packets and proofs through the pinned domain types before signing.
					codec := h.AppCodec()
					rawRecv := hermes(t, codec.MustMarshal(receive), "recv")
					rawAck := hermes(t, codec.MustMarshal(acknowledgment), "ack")
					receive = &ch.MsgRecvPacket{}
					acknowledgment = &ch.MsgAcknowledgement{}
					codec.MustUnmarshal(rawRecv, receive)
					codec.MustUnmarshal(rawAck, acknowledgment)
				}
				claims = append(claims, receive, acknowledgment)
			}
			h.burst("sends", sends)
			packets := h.IBCKeeper.ChannelKeeper
			for i := uint64(1); i <= 10; i++ {
				require.True(t, packets.HasPacketCommitment(h.context(), "transfer", "channel-0", i))
			}
			before := h.balance("inj")
			h.certificate()
			if h.hybrid {
				h.update(t, "stake", &wt.ClientMessage{Data: h.f.Stake})
			}
			h.observe(t, 0, 1, 0, "epoch")
			h.checkpoint(1)
			h.burst("claims", claims)
			fmt.Printf("RELAY %s fee=%s\n", backend, before.Sub(h.balance("inj")))
			for i := uint64(1); i <= 10; i++ {
				require.False(t, packets.HasPacketCommitment(h.context(), "transfer", "channel-0", i))
				_, received := packets.GetPacketReceipt(h.context(), "transfer", "channel-0", i)
				require.True(t, received)
				committed, found := packets.GetPacketAcknowledgement(h.context(), "transfer", "channel-0", i)
				require.True(t, found)
				require.Equal(t, ch.CommitAcknowledgement(ack), committed)
			}
			require.Equal(t, "9999999000", h.balance("stake").String())
			require.Equal(t, "1000", h.balance(transfer.ParseDenomTrace("transfer/channel-0/lovelace").IBCDenom()).String())
		})
	}
}
