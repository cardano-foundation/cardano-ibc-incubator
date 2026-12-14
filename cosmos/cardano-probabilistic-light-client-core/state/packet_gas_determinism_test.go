package state

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"

	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/gaskv"
	storetypes "cosmossdk.io/store/types"
	ledgercbor "github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/deterministic"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

// These tests exercise the real packet transition after header authentication.
// The fixture has valid wire encoding and body hashes, not valid signatures.
func packetGasFixture(t *testing.T) (core.PacketStateSnapshot, ledger.Block, *ClientState) {
	t.Helper()
	snapshot := core.PacketStateSnapshot{Height: 41, BlockHash: hex.EncodeToString(bytes.Repeat([]byte{3}, 32)), HostTxHash: hex.EncodeToString(bytes.Repeat([]byte{4}, 32)), HostRoot: make([]byte, 32), Lanes: map[string]core.TrackedPacketLane{}}
	client := &ClientState{PacketLanePolicyId: bytes.Repeat([]byte{0x11}, 28), HostStateNftPolicyId: bytes.Repeat([]byte{0x22}, 28), HostStateNftTokenName: []byte("ibc_host_state")}
	var inputs, outputs []any
	height := cbor.Tag{Number: 121, Content: []uint64{0, 0}}
	for i := 0; i < 32; i++ {
		channel := fmt.Sprintf("channel-%d", i)
		name, err := core.PacketLaneTokenName("transfer", channel, 0, 1)
		require.NoError(t, err)
		hash := sha256.Sum256([]byte(channel))
		snapshot.Lanes[hex.EncodeToString(name)] = core.TrackedPacketLane{TxHash: hex.EncodeToString(hash[:]), State: core.PacketLaneRoot{Port: "transfer", Channel: channel, Lane: 0, LaneCount: 1, Height: 41, Root: make([]byte, 32)}}
		inputs = append(inputs, []any{hash[:], uint64(0)})
		datum, err := cbor.Marshal(cbor.Tag{Number: 121, Content: []any{[]byte("transfer"), []byte(channel), uint64(0), uint64(1), uint64(1), make([]byte, 32), cbor.RawMessage{0xa0}, cbor.RawMessage{0x80}, cbor.RawMessage{0xa0}, height, height, cbor.RawMessage{0xa0}}})
		require.NoError(t, err)
		outputs = append(outputs, map[uint64]any{0: append([]byte{0x70}, bytes.Repeat([]byte{2}, 28)...), 1: []any{uint64(5_000_000), map[cbor.ByteString]any{cbor.ByteString(client.PacketLanePolicyId): map[cbor.ByteString]uint64{cbor.ByteString(name): 1}}}, 2: []any{uint64(1), cbor.Tag{Number: 24, Content: datum}}})
	}
	body, err := cbor.Marshal(map[uint64]any{0: inputs, 1: outputs, 2: uint64(1)})
	require.NoError(t, err)
	var encoded []cbor.RawMessage
	var hashes []byte
	for _, field := range []any{[]cbor.RawMessage{body}, []map[uint64]any{{}}, map[uint64]any{}, []uint{}} {
		raw, err := cbor.Marshal(field)
		require.NoError(t, err)
		encoded = append(encoded, raw)
		hash := blake2b.Sum256(raw)
		hashes = append(hashes, hash[:]...)
	}
	header := &ledger.BabbageBlockHeader{}
	header.Signature = make([]byte, 448)
	header.Body.VrfKey = make([]byte, 32)
	header.Body.VrfResult.Output = make([]byte, 64)
	header.Body.VrfResult.Proof = make([]byte, 80)
	header.Body.OpCert.HotVkey = make([]byte, 32)
	header.Body.OpCert.Signature = make([]byte, 64)
	header.Body.BlockNumber = 42
	header.Body.PrevHash = ledger.NewBlake2b256(bytes.Repeat([]byte{3}, 32))
	bodyHash := blake2b.Sum256(hashes)
	header.Body.BlockBodyHash = ledger.NewBlake2b256(bodyHash[:])
	rawHeader, err := ledgercbor.Encode(header)
	require.NoError(t, err)
	block, err := cbor.Marshal([]any{cbor.RawMessage(rawHeader), encoded[0], encoded[1], encoded[2], encoded[3]})
	require.NoError(t, err)
	decoded, err := core.DecodeLedgerBlock(block)
	require.NoError(t, err)
	return snapshot, decoded, client
}

type packetGasResult struct {
	Error, Panic    string
	Gas             uint64
	Reference, Root [32]byte
	IO              []StoreIO
	State           map[string][]byte
}

func runPacketGas(t *testing.T, snapshot core.PacketStateSnapshot, block ledger.Block, client *ClientState, failure string, position int, limit uint64, reverse bool) (result packetGasResult) {
	t.Helper()
	raw := dbadapter.Store{DB: dbm.NewMemDB()}
	scope := sha256.Sum256([]byte("packet gas determinism"))
	lanes := snapshot.Lanes
	snapshot.Lanes = map[string]core.TrackedPacketLane{}
	keys := deterministic.SortedKeys(lanes)
	for i := range keys {
		j := i
		if reverse {
			j = len(keys) - 1 - i
		}
		snapshot.Lanes[keys[j]] = lanes[keys[j]]
	}
	reference, err := createPacketCheckpoint(raw, scope, snapshot)
	require.NoError(t, err)
	packet, err := loadPacketCheckpoint(raw, scope, reference)
	require.NoError(t, err)
	if failure == "lane" {
		key, err := hex.DecodeString(keys[position])
		require.NoError(t, err)
		packet.Lanes, err = NewSnapshotMap(raw, scope, snapshotPacketLanes).Put(packet.Lanes, key, []byte{1})
		require.NoError(t, err)
	} else if failure == "route" {
		routes := map[string]bool{}
		for _, lane := range lanes {
			routes[string(packetRouteKey(lane.State.Port, lane.State.Channel))] = true
		}
		// Exercise the rejection of a sealed route inconsistent with its live lanes.
		packet.Routes, err = NewSnapshotMap(raw, scope, snapshotPacketRoutes).Put(packet.Routes, []byte(deterministic.SortedKeys(routes)[position]), make([]byte, 8))
		require.NoError(t, err)
	}
	reference, err = savePacketCheckpoint(raw, scope, packet)
	require.NoError(t, err)
	meter := storetypes.NewGasMeter(limit)
	store := TraceStore(gaskv.NewStore(raw, meter, storetypes.KVGasConfig()), meter.GasConsumed, func(io StoreIO) { result.IO = append(result.IO, io) })
	defer func() {
		if recovered := recover(); recovered != nil {
			if _, ok := recovered.(storetypes.ErrorOutOfGas); !ok {
				panic(recovered)
			}
			result.Panic = fmt.Sprint(recovered)
		}
		result.Gas = meter.GasConsumed()
		result.State = observationStoreContents(t, raw)
	}()
	result.Reference, result.Root, err = advancePacketCheckpoint(store, scope, reference, core.FullTransactionBlock(block), client)
	if err != nil {
		result.Error = err.Error()
	}
	return result
}

func TestPacketCheckpointGasDeterminism(t *testing.T) {
	snapshot, block, client := packetGasFixture(t)
	for _, failure := range []string{"", "lane", "route"} {
		positions := []int{0}
		if failure != "" {
			positions = []int{0, 16, 31}
		}
		for _, position := range positions {
			t.Run(fmt.Sprintf("%s/%d", failure, position), func(t *testing.T) {
				baseline := runPacketGas(t, snapshot, block, client, failure, position, ^uint64(0), false)
				require.Empty(t, baseline.Panic)
				switch failure {
				case "":
					require.Empty(t, baseline.Error)
				case "lane":
					require.Equal(t, "invalid sealed packet lane", baseline.Error)
				case "route":
					require.Equal(t, "invalid route lane accounting", baseline.Error)
				}
				for _, limit := range []uint64{^uint64(0), baseline.Gas, baseline.Gas - 1} {
					expected := runPacketGas(t, snapshot, block, client, failure, position, limit, false)
					if limit < baseline.Gas {
						require.NotEmpty(t, expected.Panic)
					} else {
						require.Empty(t, expected.Panic)
					}
					// Fresh map iterators and reversed insertion exercise ordering. Comparing
					// read traces detects drift even when the total gas happens to match.
					for repeat := 0; repeat < 32; repeat++ {
						actual := runPacketGas(t, snapshot, block, client, failure, position, limit, repeat%2 == 0)
						require.Equal(t, expected.Error, actual.Error)
						require.Equal(t, expected.Panic, actual.Panic)
						require.Equal(t, expected.Gas, actual.Gas, "limit=%d repeat=%d", limit, repeat)
						require.Equal(t, expected.Reference, actual.Reference)
						require.Equal(t, expected.Root, actual.Root)
						require.Equal(t, expected.IO, actual.IO)
						require.Equal(t, expected.State, actual.State)
					}
				}
			})
		}
	}
}
