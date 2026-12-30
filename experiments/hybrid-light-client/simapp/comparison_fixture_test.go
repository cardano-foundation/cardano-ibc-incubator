package simapp

import (
	"bytes"
	"compress/gzip"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/mithriltest"
	lc "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10"
	sdk "github.com/cosmos/cosmos-sdk/types"
	transfer "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	ch "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"
)

const (
	packetKey   = "commitments/ports/transfer/channels/channel-0/sequences/2"
	receiptKey  = "receipts/ports/transfer/channels/channel-0/sequences/1"
	epochStart  = offset + 40
	epochLength = 432000
)

// Both clients start from the same trusted registry and Praos chain.
// The two mainnet certificate cases use their own signing anchors.
type comparison struct {
	chain
	history
	client              *lc.ClientState
	consensus           *lc.ConsensusState
	bootstrapCert       string
	vector              *stake
	hostTime            time.Time
	next                *lc.EpochContext
	blocks              []*lc.ProbabilisticBlock
	root, proof, absent []byte
	recv, timeout       ch.Packet
}

func sharedFixture(t *testing.T, size int, address string, vector *stake) *comparison {
	f := &comparison{chain: chainWithPools(t, size), vector: vector}
	current := f.signers.Anchor(7)
	if vector != nil {
		current = vector.anchor
		f.rawCert = string(vector.raw)
		f.cert = vector.projected
	}
	epoch := current.Epoch
	var init obj
	dec := json.NewDecoder(bytes.NewReader(f.initial))
	dec.UseNumber()
	require.NoError(t, dec.Decode(&init))
	init["point"].(obj)["epoch"] = epoch
	init["anchor"] = anchorState(current)
	r := init["rules"].(obj)
	r["first_epoch"] = epoch
	r["active_den"], r["first_slot"], r["epoch_slots"], r["window"] = 20, epochStart-epochLength, epochLength, 129600
	f.initial = encode(t, init)
	f.nativeCheckpoint(t, current)
	if vector == nil {
		f.packetHistory(t, address)
	} else {
		f.hostTime = time.Unix(1800000000, 0).UTC()
	}
	return f
}

func (f *comparison) nativeCheckpoint(t *testing.T, current mithril.Anchor) {
	epoch := current.Epoch
	c := loadBlocks(t).start
	nonce := &lc.PraosNonceState{
		EpochNonce:          c.Nonce,
		EvolvingNonce:       c.Nonce,
		CandidateNonce:      c.Nonce,
		LastEpochBlockNonce: bytes.Repeat([]byte{5}, 32),
	}
	registry := &lc.PoolRegistryState{Epoch: epoch}
	production := &lc.PoolProductionHistory{Epoch: epoch}
	credit := &lc.SettlementCreditState{Epoch: epoch}
	previous := &lc.EpochContext{
		Epoch:                 epoch,
		EpochNonce:            c.Nonce,
		SlotsPerKesPeriod:     129600,
		EpochStartSlot:        epochStart - epochLength,
		EpochEndSlotExclusive: epochStart,
	}
	nextNonce, err := core.CombinePraosNonces(c.Nonce, nonce.LastEpochBlockNonce)
	require.NoError(t, err)
	f.next = &lc.EpochContext{
		Epoch:                 epoch + 1,
		EpochNonce:            nextNonce,
		SlotsPerKesPeriod:     129600,
		EpochStartSlot:        epochStart,
		EpochEndSlotExclusive: epochStart + epochLength,
	}
	var total uint64
	for _, row := range f.genesis {
		total += row[1].(uint64)
	}
	for i, row := range f.genesis {
		id := row[0].([]byte)
		require.Equal(t, id, f.nextRows[i]["pool"])
		name := ledger.NewBlake2b224(id).Bech32("pool")
		vrf := row[2].(obj)["stable"].([]any)[0].([]byte)
		reg := &lc.PoolRegistrationBinding{PoolId: name, VrfKeyHash: vrf}
		registry.Pools = append(registry.Pools, &lc.PoolRegistrationRecord{Registration: reg, Registered: true})
		registry.Mark = append(registry.Mark, reg)
		registry.Effective = append(registry.Effective, reg)
		production.Pools = append(production.Pools, &lc.PoolProductionRecord{PoolId: name, CompletedEpochsBitmap: 1})
		previous.StakeDistribution = append(previous.StakeDistribution, &lc.StakeDistributionEntry{
			PoolId:                   name,
			Stake:                    row[1].(uint64),
			RelativeStakeNumerator:   row[1].(uint64),
			RelativeStakeDenominator: total,
			VrfKeyHash:               vrf,
		})
		f.next.StakeDistribution = append(f.next.StakeDistribution, &lc.StakeDistributionEntry{
			PoolId:     name,
			Stake:      f.nextRows[i]["amount"].(uint64),
			VrfKeyHash: vrf,
		})
	}
	// Hand the local bootstrap over to the same signing anchor as Wasm.
	// Captured certificate vectors are independent of the synthetic history.
	anchor := f.signers.Anchor(epoch - 1)
	next := &mithriltest.Network{
		AggregateVerificationKey: current.AggregateVerificationKey,
		ProtocolParametersHash:   current.ProtocolParametersHash,
	}
	cert, err := f.signers.StakeCertificate(anchor.Epoch, next, hex.EncodeToString(f.genesisRoot))
	require.NoError(t, err)
	f.bootstrapCert = cert
	const slot = offset + 34
	const timestamp = 1_799_999_970 * 1e9
	point := hex.EncodeToString(c.Hash)
	f.client = &lc.ClientState{
		ChainId:                            "local-cardano",
		LatestHeight:                       lc.NewHeight(0, 100),
		FrozenHeight:                       &lc.Height{},
		CurrentEpoch:                       epoch,
		TrustingPeriod:                     48 * time.Hour,
		MaxClockDrift:                      60 * time.Second,
		HostStateNftPolicyId:               bytes.Repeat([]byte{1}, 28),
		HostStateNftTokenName:              []byte("host"),
		PacketLanePolicyId:                 bytes.Repeat([]byte{2}, 28),
		EpochNonce:                         c.Nonce,
		EpochStakeDistribution:             previous.StakeDistribution,
		EpochContexts:                      []*lc.EpochContext{previous},
		CurrentEpochStartSlot:              previous.EpochStartSlot,
		CurrentEpochEndSlotExclusive:       epochStart,
		SlotsPerKesPeriod:                  129600,
		MaxKesEvolutions:                   c.MaxKES,
		ActiveSlotCoefficientNumerator:     1,
		ActiveSlotCoefficientDenominator:   20,
		RandomnessStabilisationWindowSlots: 129600,
		SystemStartUnixNs:                  timestamp - slot*1e9,
		SlotLengthNs:                       1e9,
		LatestCheckpointHeight:             lc.NewHeight(0, 100),
		LatestCheckpointEpoch:              epoch,
		LatestCheckpointBlockHash:          point,
		LatestCheckpointSlot:               slot,
		LatestCheckpointTimestamp:          timestamp,
		OperationalCertificateCounterHistoryStartHeight: lc.NewHeight(0, 100),
		LatestCheckpointNonceState:                      nonce,
		LatestCheckpointPoolRegistry:                    registry,
		LatestCheckpointPoolProduction:                  production,
		LatestCheckpointSettlementCredit:                credit,
		MithrilEpoch:                                    anchor.Epoch,
		MithrilAggregateVerificationKey:                 anchor.AggregateVerificationKey,
		MithrilProtocolParametersHash:                   anchor.ProtocolParametersHash,
	}
	snapshot, err := core.EncodePacketStateSnapshot(core.PacketStateSnapshot{
		Height:     100,
		BlockHash:  point,
		HostTxHash: hex.EncodeToString(make([]byte, 32)),
		HostRoot:   make([]byte, 32),
	})
	require.NoError(t, err)
	f.consensus = &lc.ConsensusState{
		Timestamp:           timestamp,
		AcceptedBlockHash:   point,
		AcceptedEpoch:       epoch,
		IbcStateRoot:        make([]byte, 32),
		NonceState:          nonce,
		PoolRegistry:        registry,
		PoolProduction:      production,
		SettlementCredit:    credit,
		PacketStateSnapshot: snapshot,
		UniquePoolsCount:    12,
		UniqueStakeBps:      10000,
		SecurityScoreBps:    10000,
	}
}

func (f *comparison) packetHistory(t *testing.T, address string) {
	timestamp := f.client.LatestCheckpointTimestamp
	f.lottery = true
	packet := func(seq uint64, denom, from, to string, expiry uint64) ch.Packet {
		data := transfer.NewFungibleTokenPacketData(denom, "100", from, to, "")
		return ch.NewPacket(data.GetBytes(), seq, "transfer", "channel-0", "transfer", "channel-0", ct.ZeroHeight(), expiry)
	}
	f.recv = packet(2, "lovelace", "cardano-sender", address, timestamp+48*3600*1e9)
	f.timeout = packet(1, sdk.DefaultBondDenom, address, "cardano-recipient", timestamp+1e9)
	f.root = hash([]byte("host"))
	lane, proof := sparse(t, packetKey, ch.CommitPacket(f.recv))
	f.proof = proof
	_, f.absent = sparse(t, receiptKey, nil)
	// Height 102 stays empty as a control. Use the original transaction
	// bodies for a one-block update, a four-block update and a large block.
	const path = "../../../scripts/benchmarks/cardano-block-openings/testdata/pallas-blocks.json.gz"
	archive, err := gzip.NewReader(bytes.NewReader(read(t, path)))
	require.NoError(t, err)
	defer archive.Close()
	var captures []struct {
		Name string
		Raw  []byte
	}
	require.NoError(t, json.NewDecoder(archive).Decode(&captures))
	f.bodies = map[int][]byte{2: samples(t)[0].raw}
	indices := map[string]int{"babbage4": 3, "babbage5": 4, "babbage6": 5, "babbage7": 6, "babbage9": 7}
	for _, capture := range captures {
		if i, ok := indices[capture.Name]; ok {
			f.bodies[i] = capture.Raw
		}
	}
	require.Len(t, f.bodies, 6)
	f.history = f.chain.history(t, bridgeTx(t, f.root, lane), 12, 0)
	for i, raw := range f.headers {
		h, err := core.DecodeLedgerHeader(raw)
		require.NoError(t, err)
		opening, err := core.EncodeBlockOpening(f.history.blocks[i])
		require.NoError(t, err)
		f.history.blocks[i] = opening
		f.blocks = append(f.blocks, &lc.ProbabilisticBlock{
			Height:    lc.NewHeight(0, h.BlockNumber()),
			Hash:      h.Hash().String(),
			Epoch:     f.next.Epoch,
			Slot:      h.SlotNumber(),
			Timestamp: f.client.SystemStartUnixNs + h.SlotNumber()*1e9,
			BlockCbor: opening,
		})
	}
	f.hostTime = time.Unix(0, int64(f.blocks[len(f.blocks)-1].Timestamp)).UTC()
}
