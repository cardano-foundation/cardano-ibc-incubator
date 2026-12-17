package probabilistic

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	state "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	sdk "github.com/cosmos/cosmos-sdk/types"
	transfer "github.com/cosmos/ibc-go/v8/modules/apps/transfer/types"
	client "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	channel "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	host "github.com/cosmos/ibc-go/v8/modules/core/24-host"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
)

// A deliberately fictional CBOR map, single test signer and new commitment
// rule. Only the parent block comes from a Cardano node. This models a reader
// upgrade, not Praos, the HFC or a production client update.
type arbitraryEraHeader struct {
	Parent       string
	Number, Slot uint64
	Digest       [32]byte
}

type arbitraryEraRoots struct{ Host, Lane []byte }

type arbitraryEraEnvelope struct{ Header, Signature, Body []byte }

func arbitraryEraDigest(body []byte) [32]byte {
	return sha256.Sum256(append([]byte("arbitrary-era-body-v1/"), body...))
}

func (h *upgradeHarness) applyArbitraryEra(raw []byte, key ed25519.PublicKey, activation uint64) error {
	h.t.Helper()
	store := h.app.IBCKeeper.ClientKeeper.ClientStore(h.ctx, upgradeRoutes[0].client)
	cdc := h.app.AppCodec()
	cs, ok := getClientState(store, cdc)
	if !ok {
		return errors.New("missing parent")
	}
	var roots arbitraryEraRoots
	var env arbitraryEraEnvelope
	if err := cbor.Unmarshal(raw, &env); err != nil {
		return err
	}
	if !ed25519.Verify(key, env.Header, env.Signature) {
		return errors.New("invalid test signature")
	}
	var hdr arbitraryEraHeader
	if err := cbor.Unmarshal(env.Header, &hdr); err != nil {
		return err
	}
	if hdr.Slot < activation || hdr.Slot <= cs.LatestCheckpointSlot {
		return errors.New("too early")
	}
	if hdr.Number != cs.LatestCheckpointHeight.RevisionHeight+1 || hdr.Parent != cs.LatestCheckpointBlockHash {
		return errors.New("wrong parent")
	}
	if hdr.Digest != arbitraryEraDigest(env.Body) {
		return errors.New("body mismatch")
	}
	if err := cbor.Unmarshal(env.Body, &roots); err != nil {
		return err
	}
	if len(roots.Host) != 32 || len(roots.Lane) != 32 {
		return errors.New("invalid roots")
	}
	id := sha256.Sum256(env.Header)
	snapshot := h.arbitraryEraSnapshot(hdr.Number, hex.EncodeToString(id[:]), roots)
	return state.ActivateRehearsalBlock(coreContext(h.ctx), coreCodec{cdc}, store, hdr.Slot, snapshot)
}

// These roots describe the simulated channel. The Cardano UTxOs are fixtures.
func (h *upgradeHarness) arbitraryEraSnapshot(n uint64, hash string, roots arbitraryEraRoots) core.PacketStateSnapshot {
	h.t.Helper()
	tag, err := core.PacketLaneTokenName(upgradePort, upgradeCardanoChannel, 0, 1)
	require.NoError(h.t, err)
	return core.PacketStateSnapshot{
		Height: n, BlockHash: hash, HostTxHash: strings.Repeat("12", 32), HostRoot: roots.Host,
		Lanes: map[string]core.TrackedPacketLane{hex.EncodeToString(tag): {
			State:  core.PacketLaneRoot{Height: n, Port: upgradePort, Channel: upgradeCardanoChannel, Lane: 0, LaneCount: 1, Version: n, Root: roots.Lane},
			TxHash: strings.Repeat("34", 32), OutputIndex: 1,
		}},
	}
}

func (h *upgradeHarness) installDijkstraParent(n, slot uint64, hash string, start uint64, roots arbitraryEraRoots) {
	h.t.Helper()
	store := h.app.IBCKeeper.ClientKeeper.ClientStore(h.ctx, upgradeRoutes[0].client)
	cs := newProbabilisticTestClientState()
	cs.SystemStartUnixNs = start
	cs.LatestHeight = NewHeight(0, n)
	cs.OperationalCertificateCounterHistoryStartHeight = cs.LatestHeight
	con := newProbabilisticTestConsensusState(hash, n)
	timestamp, err := cs.DeriveTimestampFromSlot(slot)
	require.NoError(h.t, err)
	con.Timestamp = timestamp
	con.IbcStateRoot = roots.Host
	con.PacketStateSnapshot, err = core.EncodePacketStateSnapshot(h.arbitraryEraSnapshot(n, hash, roots))
	require.NoError(h.t, err)
	installTestCheckpoint(h.t, h.ctx.WithBlockTime(h.ctx.BlockTime().Add(-state.VerificationRetentionGracePeriod-time.Second)), h.app.AppCodec(), store, cs, con)
	setConsensusMetadataWithValues(store, cs.LatestHeight, client.GetSelfHeight(h.ctx), uint64(h.ctx.BlockTime().UnixNano()))
}

func TestArbitraryEraInFlight(t *testing.T) {
	h := newUpgradeHarness(t)
	capture, err := os.ReadFile("../../tests/cardano-hard-fork/boundary.hex")
	require.NoError(t, err)
	blocks := strings.Fields(string(capture))
	require.Len(t, blocks, 2)
	raw, err := hex.DecodeString(blocks[1])
	require.NoError(t, err)
	parent, err := ledger.NewBlockFromCbor(ledger.BlockTypeDijkstra, raw)
	require.NoError(t, err)
	n := parent.BlockNumber() + 1
	activation := parent.SlotNumber() + 10
	_, hostRoot := acceptanceProof(t, h.hostValues(), "channelEnds/ports/transfer/channels/"+upgradeCardanoChannel)
	start := uint64(h.ctx.BlockTime().UnixNano()) - parent.SlotNumber()*newProbabilisticTestClientState().SlotLengthNs
	incoming := cardanoPacket(1, "lovelace", "100", h.user.String())
	h.sendFromCardano(incoming)
	oldPath := host.PacketCommitmentPath(incoming.SourcePort, incoming.SourceChannel, incoming.Sequence)
	oldProof, oldRoot := acceptanceProof(t, h.lane, oldPath)
	h.installDijkstraParent(n-1, parent.SlotNumber(), parent.Hash().String(), start, arbitraryEraRoots{hostRoot, oldRoot})
	parentHeight := client.NewHeight(0, parent.BlockNumber())
	processedAt := uint64(h.ctx.BlockTime().UnixNano())
	processedHeight := client.GetSelfHeight(h.ctx)
	readClientAndParent := func() (*ClientState, *ConsensusState) {
		t.Helper()
		store := h.app.IBCKeeper.ClientKeeper.ClientStore(h.ctx, upgradeRoutes[0].client)
		cs, ok := getClientState(store, h.app.AppCodec())
		require.True(t, ok)
		timestamp, ok := GetProcessedTime(store, parentHeight)
		require.True(t, ok)
		require.Equal(t, processedAt, timestamp)
		height, ok := GetProcessedHeight(store, parentHeight)
		require.True(t, ok)
		require.Equal(t, processedHeight, height)
		old, ok := GetConsensusState(store, h.app.AppCodec(), parentHeight)
		require.True(t, ok)
		return cs, old
	}
	original, old := readClientAndParent()
	require.Equal(t, parent.Hash().String(), old.AcceptedBlockHash)
	require.Equal(t, original.CheckpointReference, old.CheckpointReference)
	packet, err := h.sendLocally(sdk.NewInt64Coin(sdk.DefaultBondDenom, 1000))
	require.NoError(t, err)
	sentAt := h.ctx.BlockTime()
	route := h.localChannel()
	before := h.hostStores()
	t.Logf("Dijkstra anchor #%d slot %d. Pending packet %d on %s.", n-1, parent.SlotNumber(), packet.Sequence, packet.SourceChannel)
	h.recvOnCardano(packet, successAck)
	path := host.PacketAcknowledgementPath(packet.DestinationPort, packet.DestinationChannel, packet.Sequence)
	proof, laneRoot := acceptanceProof(t, h.lane, path)
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	body := h.encode(arbitraryEraRoots{hostRoot, laneRoot})
	makeBlock := func(slot uint64, prev string) arbitraryEraEnvelope {
		header := h.encode(arbitraryEraHeader{prev, n, slot, arbitraryEraDigest(body)})
		return arbitraryEraEnvelope{header, ed25519.Sign(priv, header), body}
	}
	next := makeBlock(activation, parent.Hash().String())
	wire := h.encode(next)
	// Only the simulated Cosmos software upgrade installs the new reader.
	apply := func(input []byte) error {
		_, err := core.DecodeOpeningEnvelope(input)
		return err
	}
	_, err = ledger.NewBlockFromCbor(ledger.BlockTypeDijkstra, wire)
	require.Error(t, err)
	require.Error(t, apply(wire))
	require.Equal(t, before, h.hostStores())
	h.applyHostUpgrade(func() {
		apply = func(input []byte) error {
			return h.applyArbitraryEra(input, pub, activation)
		}
	})
	require.Equal(t, before, h.hostStores())
	h.advance(time.Duration(activation-parent.SlotNumber())*time.Second - h.ctx.BlockTime().Sub(sentAt))
	badBody := next
	badBody.Body = bytes.Clone(next.Body)
	badBody.Body[len(badBody.Body)-1] ^= 1
	badSig := next
	badSig.Signature = make([]byte, ed25519.SignatureSize)
	for _, tc := range []struct {
		env arbitraryEraEnvelope
		why string
	}{
		{makeBlock(activation-1, parent.Hash().String()), "too early"},
		{makeBlock(activation, strings.Repeat("ff", 32)), "wrong parent"},
		{badBody, "body mismatch"}, {badSig, "invalid test signature"},
	} {
		err := apply(h.encode(tc.env))
		require.ErrorContains(t, err, tc.why)
		require.Equal(t, before, h.hostStores())
	}
	require.NoError(t, apply(wire))
	after := h.hostStores()
	require.ErrorContains(t, apply(wire), "too early")
	require.Equal(t, after, h.hostStores())
	updated, retained := readClientAndParent()
	require.Equal(t, old, retained)
	require.Equal(t, original.StorageNamespace, updated.StorageNamespace)
	require.Equal(t, original.VerificationGeneration, updated.VerificationGeneration)
	require.Equal(t, original.OperationalCertificateCounterHistoryStartHeight, updated.OperationalCertificateCounterHistoryStartHeight)
	require.Equal(t, original.MithrilEpoch, updated.MithrilEpoch)
	require.Equal(t, original.MithrilAggregateVerificationKey, updated.MithrilAggregateVerificationKey)
	require.Equal(t, original.MithrilProtocolParametersHash, updated.MithrilProtocolParametersHash)
	require.NotEqual(t, original.CheckpointReference, updated.CheckpointReference)
	require.Equal(t, n, updated.LatestHeight.RevisionHeight)
	id := sha256.Sum256(next.Header)
	require.Equal(t, hex.EncodeToString(id[:]), updated.LatestCheckpointBlockHash)

	// Use the saved proof only after advancing the client to ArbitraryEra.
	received, err := h.app.IBCKeeper.RecvPacket(h.ctx, channel.NewMsgRecvPacket(incoming, oldProof, parentHeight, h.relayer))
	require.NoError(t, err)
	require.Equal(t, channel.SUCCESS, received.Result)
	// The acknowledgement exists only in the successor's lane.
	_, err = h.app.IBCKeeper.Acknowledgement(h.ctx, channel.NewMsgAcknowledgement(packet, successAck, proof, parentHeight, h.relayer))
	require.Error(t, err)
	for _, expected := range []channel.ResponseResultType{channel.SUCCESS, channel.NOOP} {
		res, err := h.app.IBCKeeper.Acknowledgement(h.ctx, channel.NewMsgAcknowledgement(packet, successAck, proof, client.NewHeight(0, n), h.relayer))
		require.NoError(t, err)
		require.Equal(t, expected, res.Result)
		t.Logf("ArbitraryEra #%d slot %d acknowledgement: %s", n, activation, res.Result)
	}
	require.Empty(t, h.app.IBCKeeper.ChannelKeeper.GetPacketCommitment(h.ctx, packet.SourcePort, packet.SourceChannel, packet.Sequence))
	require.Equal(t, route, h.localChannel())
	escrow := transfer.GetEscrowAddress(packet.SourcePort, packet.SourceChannel)
	require.Equal(t, int64(1000), h.app.BankKeeper.GetBalance(h.ctx, escrow, sdk.DefaultBondDenom).Amount.Int64())
	require.Equal(t, int64(9000), h.app.BankKeeper.GetBalance(h.ctx, h.user, sdk.DefaultBondDenom).Amount.Int64())
}
