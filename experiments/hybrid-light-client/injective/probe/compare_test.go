package hybrid

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"testing"

	lc "github.com/InjectiveLabs/injective-core/injective-chain/modules/cardano-probabilistic-light-client"
	"github.com/InjectiveLabs/injective-core/injective-chain/modules/cardano-probabilistic-light-client/internal/core/state"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	transfer "github.com/cosmos/ibc-go/v8/modules/apps/transfer/types"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	ch "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	"github.com/cosmos/ibc-go/v8/modules/core/exported"
	"github.com/stretchr/testify/require"
)

func (h *host) update(t *testing.T, label string, messages ...exported.ClientMessage) {
	t.Helper()
	var msgs []sdk.Msg
	for _, message := range messages {
		msg, err := ct.NewMsgUpdateClient(h.id, message, h.f.Address)
		require.NoError(t, err)
		msgs = append(msgs, msg)
	}
	h.send(label, msgs...)
}

func (h *host) observe(t *testing.T, start, end, i int, label string) {
	if h.hybrid {
		h.update(t, label, &wt.ClientMessage{Data: h.f.Obs[i]})
		return
	}
	client := h.client()
	var blocks []*lc.ProbabilisticBlock
	for _, b := range h.f.Blocks {
		v := new(lc.ProbabilisticBlock)
		require.NoError(t, v.Unmarshal(b))
		blocks = append(blocks, v)
	}
	header := &lc.ProbabilisticHeader{
		TrustedHeight: lc.NewHeight(0, uint64(100+start)),
		AnchorBlock:   blocks[end-1], BridgeBlocks: blocks[start : end-1],
	}
	for i := end; i < end+24; i++ {
		b := *blocks[i]
		b.BlockCbor = nil
		b.HeaderCbor = h.f.Headers[i]
		header.DescendantBlocks = append(header.DescendantBlocks, &b)
	}
	if start == 0 {
		header.NewEpochContext = new(lc.EpochContext)
		require.NoError(t, header.NewEpochContext.Unmarshal(h.f.Next))
	}
	steps, id, err := lc.BuildObservationPlan(client.(*lc.ClientState), header, nil, uint64(h.f.Size), 4)
	require.NoError(t, err)
	// As in Hermes submit_batched, only adjacent block appends share a
	// transaction. Each contains at most four blocks and each tx four appends.
	for i := 0; i < len(steps); {
		group := []exported.ClientMessage{steps[i]}
		appendBlocks := steps[i].ObservationChunk.Operation == state.ObservationAppendBlocks
		i++
		for appendBlocks && i < len(steps) && len(group) < 4 && steps[i].ObservationChunk.Operation == state.ObservationAppendBlocks {
			group = append(group, steps[i])
			i++
		}
		h.update(t, label, group...)
	}
	seq := steps[len(steps)-1].ObservationChunk.Sequence
	activate := func() {
		seq++
		chunk := &lc.ObservationChunk{Operation: state.ObservationActivate, SessionId: id, Sequence: seq}
		h.update(t, label, &lc.ProbabilisticHeader{ObservationChunk: chunk})
	}
	activate()
	if start == 0 {
		// The first activation installs the certified epoch table. Publication
		// takes a second activation of that same completed observation.
		require.Equal(t, ct.NewHeight(0, 100), h.client().GetLatestHeight())
		activate()
	}
}

func (h *host) certificate() {
	t, f := h.t, h.f
	if h.hybrid {
		h.update(t, "cert", &wt.ClientMessage{Data: f.Cert})
	} else {
		h.update(t, "cert", &lc.MithrilStakeCertificates{Certificates: []string{f.Raw}})
	}
	if f.Epoch == 0 {
		return
	}
	if h.hybrid {
		var got struct {
			Anchor struct {
				Epoch           uint64
				AVK, Parameters string
			}
			Root []byte `json:"next_root"`
		}
		require.NoError(t, json.Unmarshal(h.client().(*wt.ClientState).Data, &got))
		require.Equal(t, f.Epoch, got.Anchor.Epoch)
		require.Equal(t, f.Avk, got.Anchor.AVK)
		require.Equal(t, f.Params, got.Anchor.Parameters)
		require.Equal(t, f.Expected, got.Root)
	} else {
		got := h.client().(*lc.ClientState)
		require.Equal(t, f.Epoch, got.MithrilEpoch)
		require.Equal(t, f.Avk, got.MithrilAggregateVerificationKey)
		require.Equal(t, f.Params, got.MithrilProtocolParametersHash)
	}
}

func (h *host) checkpoint(end int) {
	t := h.t
	ctx := h.context()
	var b lc.ProbabilisticBlock
	require.NoError(t, b.Unmarshal(h.f.Blocks[end-1]))
	height := ct.NewHeight(0, b.Height.RevisionHeight)
	client := h.client()
	require.Equal(t, height, client.GetLatestHeight())
	ck := h.IBCKeeper.ClientKeeper
	ts, e := client.GetTimestampAtHeight(ctx, ck.ClientStore(ctx, h.id), h.AppCodec(), height)
	require.NoError(t, e)
	require.Equal(t, b.Timestamp, ts)
	record, found := ck.GetClientConsensusState(ctx, h.id, height)
	require.True(t, found)
	if h.hybrid {
		var v struct {
			Root  []byte
			Point struct {
				Hash  []byte
				Epoch uint64
			}
		}
		require.NoError(t, json.Unmarshal(record.(*wt.ConsensusState).Data, &v))
		require.Equal(t, b.Hash, hex.EncodeToString(v.Point.Hash))
		require.Equal(t, b.Epoch, v.Point.Epoch)
		require.Equal(t, h.f.Root, v.Root)
	} else {
		r := record.(*lc.ConsensusState)
		require.Equal(t, b.Hash, r.AcceptedBlockHash)
		require.Equal(t, b.Epoch, r.AcceptedEpoch)
		require.Equal(t, h.f.Root, r.IbcStateRoot)
	}
}

func (h *host) fund(seq uint64, expiry uint64) ch.Packet {
	p := transfer.NewFungibleTokenPacketData("stake", "100", h.f.Address, "cardano-recipient", "")
	packet := ch.NewPacket(p.GetBytes(), seq, "transfer", "channel-0", "transfer", "channel-0", ct.ZeroHeight(), expiry)
	h.send("send", transfer.NewMsgTransfer("transfer", "channel-0", sdk.NewInt64Coin("stake", 100), h.f.Address, "cardano-recipient", ct.ZeroHeight(), expiry, ""))
	require.Equal(h.t, ch.CommitPacket(h.AppCodec(), packet), h.IBCKeeper.ChannelKeeper.GetPacketCommitment(h.context(), "transfer", "channel-0", seq))
	return packet
}

func (h *host) refund(timeout ch.Packet, height ct.Height) {
	before := h.balance("stake")
	h.send("timeout", ch.NewMsgTimeout(timeout, 1, h.f.Absent, height, h.f.Address))
	require.False(h.t, h.IBCKeeper.ChannelKeeper.HasPacketCommitment(h.context(), "transfer", "channel-0", timeout.Sequence))
	require.Equal(h.t, before.AddRaw(100).String(), h.balance("stake").String())
}

func TestCompare(t *testing.T) {
	for _, n := range []int{12, 661, 671, 2500, 5376} {
		for _, hybrid := range []bool{true, false} {
			name := "native"
			if hybrid {
				name = "hybrid"
			}
			t.Run(fmt.Sprintf("%d/%s", n, name), func(t *testing.T) {
				h := setup(t, n, hybrid, false)
				if h.f.Epoch != 0 {
					h.certificate()
					return
				}
				var timeout, recv ch.Packet
				require.NoError(t, timeout.Unmarshal(h.f.Timeout))
				require.NoError(t, recv.Unmarshal(h.f.Recv))
				timeout = h.fund(1, timeout.TimeoutTimestamp)
				h.certificate()
				if hybrid {
					h.update(t, "stake", &wt.ClientMessage{Data: h.f.Stake})
				}
				for i, v := range []struct {
					start, end int
					label      string
				}{{0, 1, "epoch"}, {1, 2, "empty"}, {2, 3, "one"}, {3, 7, "four"}, {7, 8, "large"}} {
					h.observe(t, v.start, v.end, i, v.label)
					h.checkpoint(v.end)
				}
				height := ct.NewHeight(0, 108)
				h.send("recv", ch.NewMsgRecvPacket(recv, h.f.Proof, height, h.f.Address))
				require.Equal(t, "100", h.balance(transfer.ParseDenomTrace("transfer/channel-0/lovelace").IBCDenom()).String())
				_, ok := h.IBCKeeper.ChannelKeeper.GetPacketAcknowledgement(h.context(), "transfer", "channel-0", 2)
				require.True(t, ok)
				h.refund(timeout, height)
				require.Equal(t, "10000000000", h.balance("stake").String())
			})
		}
	}
}
