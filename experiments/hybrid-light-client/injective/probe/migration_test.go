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

func (h *host) transfers() saved {
	t := h.t
	var timeout ch.Packet
	require.NoError(t, timeout.Unmarshal(h.f.Timeout))
	s := saved{Val: h.val, Packets: []ch.Packet{
		h.fund(1, timeout.TimeoutTimestamp),
		h.fund(2, uint64(h.now.Add(24*time.Hour).UnixNano())),
	}}
	return s
}

func (h *host) govern(s saved, version string, payload []byte, before func()) saved {
	t := h.t
	s.Client = h.client().(*wt.ClientState).Data
	s.Sum = h.client().(*wt.ClientState).Checksum
	h.pending(s)
	code := read(t, os.Getenv("HYBRID_WASM")+"/"+version+".wasm")
	var compressed bytes.Buffer
	w := gzip.NewWriter(&compressed)
	_, e := w.Write(code)
	require.NoError(t, e)
	require.NoError(t, w.Close())
	sum := sha256.Sum256(code)
	require.False(t, wt.HasChecksum(h.context(), sum[:]))
	_, e = h.IBCWasmKeeper.MigrateContract(h.context(), wt.NewMsgMigrateContract(h.f.Address, h.id, sum[:], payload))
	require.ErrorContains(t, e, "expected")
	params, e := h.GovKeeper.Params.Get(h.context())
	require.NoError(t, e)
	actions := []sdk.Msg{
		wt.NewMsgStoreCode(h.authority, compressed.Bytes()),
		wt.NewMsgMigrateContract(h.authority, h.id, sum[:], payload),
	}
	proposal, e := gov.NewMsgSubmitProposal(actions, params.MinDeposit, h.f.Address, "",
		"Upgrade Cardano client", "Store the new code and migrate the existing client.", false)
	require.NoError(t, e)
	h.send("proposal", proposal)
	h.send("vote", gov.NewMsgVote(signer(), 1, gov.OptionYes, ""))
	p, e := h.GovKeeper.Proposals.Get(h.context(), 1)
	require.NoError(t, e)
	require.Equal(t, gov.StatusVotingPeriod, p.Status)
	h.pending(s)
	if before != nil {
		before()
	}
	h.now = p.VotingEndTime.Add(time.Second)
	h.block()
	p, e = h.GovKeeper.Proposals.Get(h.context(), 1)
	require.NoError(t, e)
	require.Equal(t, gov.StatusPassed, p.Status, p.FailedReason)
	s.Now = h.now
	s.Sum = sum[:]
	h.pending(s)
	return s
}

func TestMigration(t *testing.T) {
	h := setup(t, 12, true, true)
	s := h.transfers()
	h.certificate()
	s = h.govern(s, "v2", []byte("{}"), nil)
	require.Equal(t, "2", string(h.IBCKeeper.ClientKeeper.ClientStore(h.context(), h.id).Get([]byte("version"))))
	fmt.Printf("MIGRATED %s %x -> %x, two pending transfers, block %d\n", h.id, h.v1, s.Sum, h.LastBlockHeight())
	s.Height = h.LastBlockHeight()
	h.saveSnapshot()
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
	h.finish(s)
}

func (h *host) finish(s saved) {
	t := h.t
	height := ct.NewHeight(0, 101)
	require.Equal(t, height, h.client().GetLatestHeight())
	h.send("ack", ch.NewMsgAcknowledgement(s.Packets[1], h.f.Ack, h.f.AckProof, height, h.f.Address))
	require.False(t, h.IBCKeeper.ChannelKeeper.HasPacketCommitment(h.context(), "transfer", "channel-0", 2))
	require.Equal(t, "9999999800", h.balance("stake").String())
	h.refund(s.Packets[0], height)
	require.Equal(t, "9999999900", h.balance("stake").String())
	fmt.Println("acknowledged 2, refunded 1, both commitments cleared")
}

// The new signed body is incompatible with v2 even in a complete raw
// block. Only governance changes the decoder and the activation epoch.
func TestArbitraryEra(t *testing.T) {
	h := setup(t, 12, true, false)
	s := h.transfers()
	h.prepared()
	before := h.client()
	msg := h.message(h.f.Fork)
	_, _, err := h.Simulate(h.sign(maxGas, msg))
	require.ErrorContains(t, err, "unexpected header body")
	require.Equal(t, before, h.client())
	var old []byte
	payload := []byte(`{"activation_epoch":8}`)
	s = h.govern(s, "arbitrary-era", payload, func() {
		old = h.sign(maxGas, h.message(h.f.AckUpdate))
		check, e := h.CheckTx(&abci.CheckTxRequest{Tx: old, Type: abci.CHECK_TX_TYPE_CHECK})
		require.NoError(t, e)
		require.Zero(t, check.Code, check.Log)
	})
	store := h.IBCKeeper.ClientKeeper.ClientStore(h.context(), h.id)
	require.Nil(t, store.Get([]byte("version")))
	require.JSONEq(t, `{"schema":3,"activation_epoch":8}`, string(store.Get([]byte("eraSchedule"))))
	recheck, e := h.CheckTx(&abci.CheckTxRequest{Tx: old, Type: abci.CHECK_TX_TYPE_RECHECK})
	require.NoError(t, e)
	require.NotZero(t, recheck.Code)
	require.Contains(t, recheck.Log, "expected ArbitraryEra header")
	h.pending(s)
	h.send("fork", msg)
	h.finish(s)
}
