package hybrid

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	abci "github.com/cometbft/cometbft/abci/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	gov "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	ch "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"
)

type saved struct {
	Height  int64
	Now     time.Time
	Val     abci.Validator
	Packets []ch.Packet
	Client  []byte
	Sum     []byte
}

func (h *host) pending(s saved) {
	t := h.t
	state := h.client().(*wt.ClientState)
	require.Equal(t, s.Client, state.Data)
	require.Equal(t, s.Sum, []byte(state.Checksum))
	require.Equal(t, ct.NewHeight(0, 100), state.LatestHeight)
	k := h.IBCKeeper.ChannelKeeper
	for _, p := range s.Packets {
		require.Equal(t, ch.CommitPacket(h.AppCodec(), p), k.GetPacketCommitment(h.context(), "transfer", "channel-0", p.Sequence))
	}
	require.Equal(t, "9999999800", h.balance("stake").String())
}

func TestMigration(t *testing.T) {
	h := setup(t, 12, true, true)
	var timeout ch.Packet
	require.NoError(t, timeout.Unmarshal(h.f.Timeout))
	s := saved{Val: h.val, Packets: []ch.Packet{
		h.fund(1, timeout.TimeoutTimestamp),
		h.fund(2, uint64(h.now.Add(24*time.Hour).UnixNano())),
	}}
	h.certificate()
	s.Client = h.client().(*wt.ClientState).Data
	s.Sum = h.v1
	h.pending(s)
	code := read(t, os.Getenv("HYBRID_WASM")+"/v2.wasm")
	var compressed bytes.Buffer
	w := gzip.NewWriter(&compressed)
	_, e := w.Write(code)
	require.NoError(t, e)
	require.NoError(t, w.Close())
	sum := sha256.Sum256(code)
	require.False(t, wt.HasChecksum(h.context(), sum[:]))
	_, e = h.IBCWasmKeeper.MigrateContract(h.context(), wt.NewMsgMigrateContract(h.f.Address, h.id, sum[:], []byte("{}")))
	require.ErrorContains(t, e, "expected")
	params, e := h.GovKeeper.Params.Get(h.context())
	require.NoError(t, e)
	actions := []sdk.Msg{
		wt.NewMsgStoreCode(h.authority, compressed.Bytes()),
		wt.NewMsgMigrateContract(h.authority, h.id, sum[:], []byte("{}")),
	}
	proposal, e := gov.NewMsgSubmitProposal(actions, params.MinDeposit, h.f.Address, "",
		"Upgrade Cardano client", "Store v2 and migrate the existing client.", false)
	require.NoError(t, e)
	h.send("proposal", proposal)
	h.send("vote", gov.NewMsgVote(signer(), 1, gov.OptionYes, ""))
	p, e := h.GovKeeper.Proposals.Get(h.context(), 1)
	require.NoError(t, e)
	require.Equal(t, gov.StatusVotingPeriod, p.Status)
	h.pending(s)
	h.now = p.VotingEndTime.Add(time.Second)
	h.block()
	p, e = h.GovKeeper.Proposals.Get(h.context(), 1)
	require.NoError(t, e)
	require.Equal(t, gov.StatusPassed, p.Status, p.FailedReason)
	s.Now = h.now
	s.Sum = sum[:]
	h.pending(s)
	require.Equal(t, "2", string(h.IBCKeeper.ClientKeeper.ClientStore(h.context(), h.id).Get([]byte("version"))))
	fmt.Printf("MIGRATED %s %x -> %x, two pending transfers, block %d\n", h.id, h.v1, sum, h.LastBlockHeight())
	s.Height = h.LastBlockHeight()
	require.NoError(t, os.WriteFile(h.home+"/pending.json", enc(t, s), 0600))
}

// The runner starts a second process. Neither the SDK check state nor
// the VM cache can survive the restart.
func TestResume(t *testing.T) {
	var s saved
	require.NoError(t, json.Unmarshal(read(t, "restart/pending.json"), &s))
	sdk.DefaultBondDenom = "inj"
	h := &host{t: t, home: "restart", hybrid: true, id: wt.Wasm + "-0", now: s.Now, val: s.Val}
	require.NoError(t, json.Unmarshal(read(t, "fixtures/12.json"), &h.f))
	h.open()
	t.Cleanup(func() { require.NoError(t, h.Close()) })
	require.Equal(t, s.Height, h.LastBlockHeight())
	h.pending(s)
	msg, err := ct.NewMsgUpdateClient(h.id, &wt.ClientMessage{Data: h.f.Stake}, h.f.Address)
	require.NoError(t, err)
	raw := h.sign(maxGas, msg)
	// Verify the actual height and time seen by the admission handler.
	// A guessed wall clock can also make the Wasm environment constructible.
	check, _ := h.GetContextForCheckTx(raw).CacheContext()
	tx, err := h.TxConfig().TxDecoder()(raw)
	require.NoError(t, err)
	checked, err := h.AnteHandler()(check, tx, true)
	require.NoError(t, err)
	require.Equal(t, s.Height, checked.BlockHeight())
	require.True(t, s.Now.Equal(checked.BlockTime()))
	require.True(t, s.Now.Equal(checked.HeaderInfo().Time))
	require.Equal(t, s.Height, checked.HeaderInfo().Height)
	response, err := h.Query(context.Background(), &abci.QueryRequest{Path: "/app/simulate", Data: raw})
	require.NoError(t, err)
	require.Zero(t, response.Code, response.Log)
	// No empty block to populate the header. CheckTx and both proposal
	// handlers must accept this transaction in the first block after restart.
	h.submit("stake", false, msg)
	require.Equal(t, s.Height+1, h.LastBlockHeight())
	h.update(t, "postMigration", &wt.ClientMessage{Data: h.f.AckUpdate})
	height := ct.NewHeight(0, 101)
	require.Equal(t, height, h.client().GetLatestHeight())
	h.send("ack", ch.NewMsgAcknowledgement(s.Packets[1], h.f.Ack, h.f.AckProof, height, h.f.Address))
	require.False(t, h.IBCKeeper.ChannelKeeper.HasPacketCommitment(h.context(), "transfer", "channel-0", 2))
	require.Equal(t, "9999999800", h.balance("stake").String())
	h.refund(s.Packets[0], height)
	require.Equal(t, "9999999900", h.balance("stake").String())
	fmt.Println("acknowledged 2, refunded 1, both commitments cleared")
}
