package simapp

import (
	"encoding/json"
	"math/big"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/ledger/conway"
	plutus "github.com/blinklabs-io/plutigo/data"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	transfer "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	conn "github.com/cosmos/ibc-go/v10/modules/core/03-connection/types"
	ch "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	commitment "github.com/cosmos/ibc-go/v10/modules/core/23-commitment/types"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
	"github.com/stretchr/testify/require"
)

type transferHistory struct {
	Ack                json.RawMessage
	Proof, AppHash     []byte
	Packet             ch.Packet
	ReceiveTx, ProofTx string
	caribicHistory
	HostPolicy, HostName, LanePolicy []byte
	Bridge                           json.RawMessage
	Receiver, Unit                   string
}

// Start from the open connection and registered voucher of the capture.
// Store both versions up front so the only upgrade transaction is the migration.
func (f transferHistory) start(t *testing.T) (*host, *app, []byte, []byte) {
	t.Helper()
	base := f.Points[0]
	now := f.Genesis.SystemStart.Add(time.Duration(base.Slot+1) * time.Second)
	key := secp256k1.GenPrivKeyFromSecret([]byte("local 08-wasm packet migration"))
	h, w, ctx := startHost(t, now, key, true)
	w.ctx = ctx
	v1, v2 := w.store(t, "v1"), w.store(t, "v2")
	init := initialState(t, f.bootstrap(t))
	r := init["rules"].(obj)
	r["host_policy"], r["host_name"], r["lane_policy"] = f.HostPolicy, f.HostName, f.LanePolicy
	client := &wt.ClientState{Data: encode(t, init), Checksum: v1, LatestHeight: ct.NewHeight(0, base.Height)}
	consensus := &wt.ConsensusState{Data: f.Bridge}
	cdc := w.clients.Codec()
	id, err := w.clients.CreateClient(ctx, wt.Wasm, cdc.MustMarshal(client), cdc.MustMarshal(consensus))
	require.NoError(t, err)
	require.Equal(t, "08-wasm-0", id)
	h.id = id
	h.openTransfer(ctx, "connection-2", "channel-7")
	h.finalize(t)
	return h, w, v1, v2
}

func TestTransferAcrossMigration(t *testing.T) {
	var f transferHistory
	readGzip(t, "testdata/inflight.json.gz", &f)
	require.Len(t, f.Points, 2)
	require.Len(t, f.Certificates, 3)
	require.Len(t, f.Blocks, 35)
	h, w, v1, v2 := f.start(t)
	require.NotEqual(t, v1, v2)
	w.ctx = h.context()
	f.check(t, w, h.id, f.Points[0])
	channels := h.IBCKeeper.ChannelKeeper
	escrow := transfer.GetEscrowAddress("transfer", "channel-7")
	locked := func() int64 { return h.BankKeeper.GetBalance(h.context(), escrow, "stake").Amount.Int64() }
	start := h.balance()
	var fees cost
	require.Zero(t, locked())
	send := func(seq uint64, amount int64, expiry time.Time) ch.Packet {
		coin := sdk.NewInt64Coin("stake", amount)
		msg := transfer.NewMsgTransfer("transfer", "channel-7", coin, h.address.String(), f.Receiver, ct.ZeroHeight(), uint64(expiry.UnixNano()), "")
		h.sendWithDelta(t, &fees, -amount, msg)
		data := transfer.NewFungibleTokenPacketData(coin.Denom, coin.Amount.String(), msg.Sender, msg.Receiver, "")
		packet := ch.NewPacket(data.GetBytes(), seq, "transfer", "channel-7", "transfer", "channel-0", msg.TimeoutHeight, msg.TimeoutTimestamp)
		require.Equal(t, ch.CommitPacket(packet), channels.GetPacketCommitment(h.context(), "transfer", "channel-7", seq))
		return packet
	}
	first := send(1, 1000, h.now.Add(24*time.Hour))
	second := send(2, 100, h.now.Add(10*time.Minute))
	checkRoute := func() {
		t.Helper()
		ctx := h.context()
		channel, ok := channels.GetChannel(ctx, "transfer", "channel-7")
		require.True(t, ok)
		require.Equal(t, ch.OPEN, channel.State)
		require.Equal(t, []string{"connection-2"}, channel.ConnectionHops)
		require.Equal(t, ch.NewCounterparty("transfer", "channel-0"), channel.Counterparty)
		seq, ok := channels.GetNextSequenceSend(ctx, "transfer", "channel-7")
		require.True(t, ok)
		require.Equal(t, uint64(3), seq)
		connection, ok := h.IBCKeeper.ConnectionKeeper.GetConnection(ctx, "connection-2")
		require.True(t, ok)
		require.Equal(t, conn.OPEN, connection.State)
		require.Equal(t, h.id, connection.ClientId)
		require.Equal(t, exported.Active, h.route.Status(ctx, h.id))
	}
	pending := func() {
		t.Helper()
		checkRoute()
		ctx := h.context()
		for _, p := range []ch.Packet{first, second} {
			require.Equal(t, ch.CommitPacket(p), channels.GetPacketCommitment(ctx, p.SourcePort, p.SourceChannel, p.Sequence))
		}
		require.Equal(t, int64(1100), locked())
		require.Equal(t, start-1100-fees.Fee, h.balance())
	}
	pending()

	// Verify the next certificate in v1. Wait until after migration to install
	// the table so the update depends on the root saved by v1.
	proof, _, _ := project(t, f.Certificates[2])
	h.update(t, &fees, &wt.ClientMessage{Data: certMsg(t, proof)})
	client := func() *wt.ClientState {
		c, ok := h.IBCKeeper.ClientKeeper.GetClientState(h.context(), h.id)
		require.True(t, ok)
		return c.(*wt.ClientState)
	}
	before := client()
	require.Equal(t, v1, before.Checksum)
	ts, err := h.route.TimestampAtHeight(h.context(), h.id, before.LatestHeight)
	require.NoError(t, err)
	require.Less(t, ts, second.TimeoutTimestamp)
	h.send(t, &fees, wt.NewMsgMigrateContract(h.address.String(), h.id, v2, []byte("{}")))
	after := client()
	require.Equal(t, v2, after.Checksum)
	require.Equal(t, before.Data, after.Data)
	require.Equal(t, before.LatestHeight, after.LatestHeight)
	pending()
	t.Logf("migrated %s at Cosmos height %d with %d stake pending", h.id, h.LastBlockHeight(), locked())

	// Bind the first send to the proof used on Cardano. Each SimApp has a fresh
	// validator, so its overall app hash need not repeat.
	require.Equal(t, f.Packet, first)
	var membership commitment.MerkleProof
	require.NoError(t, membership.Unmarshal(f.Proof))
	key := "commitments/ports/transfer/channels/channel-7/sequences/1"
	require.NoError(t, membership.VerifyMembership(commitment.GetSDKSpecs(), commitment.NewMerkleRoot(f.AppHash), commitment.NewMerklePath([]byte("ibc"), []byte(key)), ch.CommitPacket(first)))

	final := f.Points[1]
	require.Equal(t, uint64(47), final.Slot/f.Genesis.EpochLength)
	observation, now := f.observation(t)
	h.now = now
	rows, _ := table(t, f.weights(t, 47))
	h.update(t, &fees, &wt.ClientMessage{Data: encode(t, obj{"stake": obj{"rows": rows}})})
	h.update(t, &fees, &wt.ClientMessage{Data: observation})
	pending()
	height := ct.NewHeight(0, final.Height)
	require.Equal(t, height, client().LatestHeight)
	ts, err = h.route.TimestampAtHeight(h.context(), h.id, height)
	require.NoError(t, err)
	require.GreaterOrEqual(t, ts, second.TimeoutTimestamp)
	require.Less(t, ts, first.TimeoutTimestamp)
	w.ctx = h.context()
	f.check(t, w, h.id, final)

	// The migrated client must still reject a different acknowledgement.
	trial, _ := h.context().CacheContext()
	_, err = h.IBCKeeper.Acknowledgement(trial, ch.NewMsgAcknowledgement(first, []byte(`{"error":"refund"}`), f.Ack, height, h.address.String()))
	require.ErrorContains(t, err, "wrong packet value")
	pending()

	ack := []byte(`{"result":"AQ=="}`)
	signer := h.address.String()
	delivery := ch.NewMsgAcknowledgement(first, ack, f.Ack, height, signer)
	h.send(t, &fees, delivery)
	require.False(t, channels.HasPacketCommitment(h.context(), "transfer", "channel-7", 1))
	require.True(t, channels.HasPacketCommitment(h.context(), "transfer", "channel-7", 2))
	require.Equal(t, int64(1100), locked())
	require.Equal(t, start-1100-fees.Fee, h.balance())

	// Sequence 2 belongs to a different lane that stayed empty.
	_, absent := sparse(t, "receipts/ports/transfer/channels/channel-0/sequences/2", nil)
	timeout := ch.NewMsgTimeout(second, 1, absent, height, signer)
	h.sendWithDelta(t, &fees, 100, timeout)
	require.False(t, channels.HasPacketCommitment(h.context(), "transfer", "channel-7", 2))
	require.Equal(t, int64(1000), locked())
	require.Equal(t, start-1000-fees.Fee, h.balance())

	// A relayer retry must have no effect even if it reaches execution.
	replay, commit := h.context().CacheContext()
	delivered, err := h.IBCKeeper.Acknowledgement(replay, delivery)
	require.NoError(t, err)
	require.Equal(t, ch.NOOP, delivered.Result)
	refunded, err := h.IBCKeeper.Timeout(replay, timeout)
	require.NoError(t, err)
	require.Equal(t, ch.NOOP, refunded.Result)
	commit()
	checkRoute()
	require.Equal(t, int64(1000), locked())
	require.Equal(t, start-1000-fees.Fee, h.balance())
	t.Logf("settled at Cardano height %d, 1000 stake acknowledged, 100 refunded, fees %d", final.Height, fees.Fee)
}

// Check the actual output of the receive before using its authenticated acknowledgement.
func (f transferHistory) observation(t *testing.T) ([]byte, time.Time) {
	t.Helper()
	target := f.Points[1]
	var blocks, headers [][]byte
	var last uint64
	var paid int
	var checkpoint bool
	unit := unhex(t, f.Unit)
	require.Len(t, unit, 60)
	for _, raw := range f.Blocks {
		block, err := conway.NewConwayBlockFromCbor(raw)
		require.NoError(t, err)
		last = block.SlotNumber()
		if block.BlockNumber() > target.Height {
			headers = append(headers, block.Header().Cbor())
			continue
		}
		o, err := core.EncodeBlockOpening(raw)
		require.NoError(t, err)
		blocks = append(blocks, o)
		for _, tx := range block.Transactions() {
			if tx.Hash().String() == f.ProofTx {
				require.True(t, tx.IsValid())
				require.Equal(t, uint64(46), last/f.Genesis.EpochLength)
				// The trusted Cosmos consensus state was placed in a reference
				// input on Cardano. Match its exact proof height and store root.
				datum := tx.Outputs()[0].Datum().Data.(*plutus.Constr)
				state := datum.Fields()[0].(*plutus.Constr)
				pairs := state.Fields()[1].(*plutus.Map).Pairs()
				require.Len(t, pairs, 1)
				height := plutus.NewConstr(0, plutus.NewInteger(big.NewInt(1)), plutus.NewInteger(big.NewInt(6)))
				require.True(t, height.Equal(pairs[0][0]))
				root := pairs[0][1].(*plutus.Constr).Fields()[2]
				require.True(t, plutus.NewConstr(0, plutus.NewByteString(f.AppHash)).Equal(root))
				checkpoint = true
			}
			if tx.Hash().String() != f.ReceiveTx {
				continue
			}
			require.True(t, tx.IsValid())
			require.Equal(t, uint64(47), last/f.Genesis.EpochLength)
			require.True(t, checkpoint, "missing Cosmos checkpoint")
			var used bool
			for _, ref := range tx.ReferenceInputs() {
				if ref.Id().String() == f.ProofTx && ref.Index() == 0 {
					used = true
				}
			}
			require.True(t, used, "receive must reference the captured Cosmos root")
			for _, out := range tx.Outputs() {
				if out.Assets() == nil {
					continue
				}
				amount := out.Assets().Asset(ledger.NewBlake2b224(unit[:28]), unit[28:])
				if amount == nil {
					continue
				}
				require.Equal(t, f.Receiver, out.Address().PaymentKeyHash().String())
				require.Equal(t, big.NewInt(1000), amount)
				paid++
			}
		}
	}
	require.Equal(t, 1, paid)
	require.Len(t, headers, 24)
	msg := encode(t, obj{"observe": obj{"blocks": blocks, "headers": headers}})
	return msg, f.Genesis.SystemStart.Add(time.Duration(last+1) * time.Second)
}
