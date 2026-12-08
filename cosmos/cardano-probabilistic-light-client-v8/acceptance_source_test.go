package probabilistic

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	transfer "github.com/cosmos/ibc-go/v8/modules/apps/transfer/types"
	clienttypes "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	channeltypes "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	commitmenttypes "github.com/cosmos/ibc-go/v8/modules/core/23-commitment/types"
	ics23 "github.com/cosmos/ics23/go"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

func acceptanceProof(t *testing.T, values map[string][]byte, key string) ([]byte, []byte) {
	t.Helper()
	levels := make([]map[uint64][]byte, 65)
	levels[0] = map[uint64][]byte{}
	zero := make([]byte, 32)
	for k, v := range values {
		kh, vh := sha256.Sum256([]byte(k)), sha256.Sum256(v)
		leaf := sha256.Sum256(append(append([]byte{0}, kh[:]...), vh[:]...))
		index := binary.BigEndian.Uint64(kh[:8])
		require.Nil(t, levels[0][index], "fixture keys collide")
		levels[0][index] = leaf[:]
	}
	get := func(depth int, index uint64) []byte {
		if v := levels[depth][index]; v != nil {
			return v
		}
		return zero
	}
	for depth := 0; depth < 64; depth++ {
		levels[depth+1] = map[uint64][]byte{}
		for index := range levels[depth] {
			parent := index >> 1
			left, right := get(depth, parent<<1), get(depth, parent<<1|1)
			hash := sha256.Sum256(append(append([]byte{1}, left...), right...))
			levels[depth+1][parent] = hash[:]
		}
	}
	kh := sha256.Sum256([]byte(key))
	index := binary.BigEndian.Uint64(kh[:8])
	path := []*ics23.InnerOp{}
	for depth := 0; depth < 64; depth++ {
		sibling := get(depth, index^1)
		op := &ics23.InnerOp{Hash: ics23.HashOp_SHA256, Prefix: []byte{1}}
		if index&1 == 0 {
			op.Suffix = sibling
		} else {
			op.Prefix = append(op.Prefix, sibling...)
		}
		path = append(path, op)
		index >>= 1
	}
	existence := &ics23.ExistenceProof{Key: []byte(key), Value: values[key], Path: path}
	proof := &ics23.CommitmentProof{Proof: &ics23.CommitmentProof_Exist{Exist: existence}}
	if len(values[key]) == 0 {
		proof = &ics23.CommitmentProof{Proof: &ics23.CommitmentProof_Nonexist{Nonexist: &ics23.NonExistenceProof{Key: []byte(key), Left: existence}}}
	}
	encoded, err := (&commitmenttypes.MerkleProof{Proofs: []*ics23.CommitmentProof{proof}}).Marshal()
	require.NoError(t, err)
	root := get(64, 0)
	calculated, err := core.ComputeRootFromProofPath([]byte(key), values[key], path)
	require.NoError(t, err)
	require.Equal(t, root, calculated)
	return encoded, root
}
func acceptancePacket(sequence uint64) channeltypes.Packet {
	return acceptancePacketForReceiver(sequence, acceptanceAddress("operator").String())
}
func acceptancePacketForReceiver(sequence uint64, receiver string) channeltypes.Packet {
	data := transfer.NewFungibleTokenPacketData("lovelace", "100", "cardano-local-sender", receiver, "").GetBytes()
	return channeltypes.NewPacket(data, sequence, "transfer", "channel-0", "transfer", "channel-0", clienttypes.ZeroHeight(), uint64(time.Date(2090, 1, 1, 0, 0, 0, 0, time.UTC).UnixNano()))
}
func acceptanceCommitmentKey(sequence uint64) string {
	return fmt.Sprintf("commitments/ports/transfer/channels/channel-0/sequences/%d", sequence)
}
func acceptanceLaneValues(t *testing.T, count uint64) map[string][]byte {
	return acceptanceLaneValuesForReceiver(t, count, acceptanceAddress("operator").String())
}
func acceptanceLaneValuesForReceiver(t *testing.T, count uint64, receiver string) map[string][]byte {
	t.Helper()
	values := map[string][]byte{}
	for n := uint64(1); n <= count; n++ {
		values[acceptanceCommitmentKey(n)] = channeltypes.CommitPacket(nil, acceptancePacketForReceiver(n, receiver))
	}
	return values
}
func acceptanceCBOR(t *testing.T, value any) []byte {
	t.Helper()
	encoder, err := cbor.CanonicalEncOptions().EncMode()
	require.NoError(t, err)
	raw, err := encoder.Marshal(value)
	require.NoError(t, err)
	return raw
}
func acceptanceChannelValues(t *testing.T) map[string][]byte {
	channel := cbor.Tag{Number: 121, Content: []any{
		cbor.Tag{Number: 123, Content: []any{}},
		cbor.Tag{Number: 122, Content: []any{}},
		cbor.Tag{Number: 121, Content: []any{[]byte("transfer"), []byte("channel-0")}},
		[][]byte{[]byte("connection-0")},
		[]byte("ics20-1"),
	}}
	return map[string][]byte{"channelEnds/ports/transfer/channels/channel-0": acceptanceCBOR(t, channel)}
}
func acceptanceSource(t *testing.T, root string) acceptanceHistory {
	return acceptanceSourceForReceiver(t, root, acceptanceAddress("operator").String(), false)
}
func acceptanceSourceForReceiver(t *testing.T, root, receiver string, export bool) acceptanceHistory {
	return acceptanceSourceWithActivity(t, root, receiver, export, false)
}
func acceptanceSourceWithActivity(t *testing.T, root, receiver string, export, idle bool) acceptanceHistory {
	t.Helper()
	_, hostRoot := acceptanceProof(t, acceptanceChannelValues(t), "channelEnds/ports/transfer/channels/channel-0")
	hash := blake2b.Sum256([]byte("native-bootstrap"))
	name, err := core.PacketLaneTokenName("transfer", "channel-0", 0, 1)
	require.NoError(t, err)
	_, laneRoot := acceptanceProof(t, acceptanceLaneValuesForReceiver(t, 1, receiver), acceptanceCommitmentKey(1))
	snapshot := core.PacketStateSnapshot{Height: 966, BlockHash: hex.EncodeToString(hash[:]), HostTxHash: fmt.Sprintf("%064x", 22), HostRoot: hostRoot, Lanes: map[string]core.TrackedPacketLane{hex.EncodeToString(name): {State: core.PacketLaneRoot{Height: 966, Port: "transfer", Channel: "channel-0", Lane: 0, LaneCount: 1, Version: 0, Root: laneRoot}, TxHash: fmt.Sprintf("%064x", 23), OutputIndex: 1}}}
	rawSnapshot, err := core.EncodePacketStateSnapshot(snapshot)
	require.NoError(t, err)
	transactions := map[uint64][]byte{}
	previousHost, previousLane := snapshot.HostTxHash, snapshot.Lanes[hex.EncodeToString(name)].TxHash
	points := []struct{ height, count uint64 }{{967, 1}, {1001, 2}, {1032, 2}, {1063, 3}, {1094, 4}, {1125, 5}}
	if idle {
		points = []struct{ height, count uint64 }{{1125, 2}}
	}
	for version, point := range points {
		_, laneRoot = acceptanceProof(t, acceptanceLaneValuesForReceiver(t, point.count, receiver), acceptanceCommitmentKey(1))
		heightDatum := cbor.Tag{Number: 121, Content: []uint64{0, 0}}
		commitments := map[uint64][]byte{}
		for n := uint64(1); n <= point.count; n++ {
			commitments[n] = channeltypes.CommitPacket(nil, acceptancePacketForReceiver(n, receiver))
		}
		laneDatum := cbor.Tag{Number: 121, Content: []any{[]byte("transfer"), []byte("channel-0"), uint64(0), uint64(1), uint64(version + 1), laneRoot, commitments, []uint64{}, map[uint64][]byte{}, heightDatum, heightDatum, map[string]uint64{}}}
		hostDatum := core.HostStateDatum{State: core.HostState{Version: 1, IbcStateRoot: hostRoot, BoundPort: []uint64{}}, NftPolicy: bytes.Repeat([]byte{1}, 28), Deployer: make([]byte, 28), Shutdown: cbor.RawMessage{0x80}}
		output := func(policy, name, datum []byte) map[uint64]any {
			return map[uint64]any{0: append([]byte{0x70}, bytes.Repeat([]byte{0x22}, 28)...), 1: []any{uint64(2_000_000), map[cbor.ByteString]any{cbor.ByteString(policy): map[cbor.ByteString]uint64{cbor.ByteString(name): 1}}}, 2: []any{uint64(1), cbor.Tag{Number: 24, Content: datum}}}
		}
		hostBytes, _ := hex.DecodeString(previousHost)
		laneBytes, _ := hex.DecodeString(previousLane)
		inputs := []any{[]any{hostBytes, uint64(0)}, []any{laneBytes, uint64(1)}}
		if version > 0 {
			inputs = append(inputs, []any{hostBytes, uint64(2)})
		}
		body := map[uint64]any{0: inputs, 1: []any{output(bytes.Repeat([]byte{1}, 28), []byte("host-state"), acceptanceCBOR(t, hostDatum)), output(bytes.Repeat([]byte{4}, 28), name, acceptanceCBOR(t, laneDatum)), map[uint64]any{0: append([]byte{0x70}, bytes.Repeat([]byte{0x33}, 28)...), 1: point.count * 100}}, 2: uint64(1)}
		raw := acceptanceCBOR(t, body)
		transactions[point.height] = raw
		txHash := blake2b.Sum256(raw)
		previousHost, previousLane = hex.EncodeToString(txHash[:]), hex.EncodeToString(txHash[:])
	}
	input := filepath.Join(root, "source-input.json")
	output := filepath.Join(root, "source-history.json")
	request := map[string]any{"Transactions": transactions, "Snapshot": rawSnapshot}
	if os.Getenv("INJECTIVE_BLOCK_BUDGET") == "1" {
		request["PoolRegistrationHeight"] = uint64(967)
	}
	fixtureName := "native-recovery.json.gz"
	if idle {
		request["SlotLengthNs"] = uint64(time.Second)
		fixtureName = "native-idle.json.gz"
	}
	if os.Getenv("LIVE_READINESS_PROFILE") == "1" {
		request["SlotLengthNs"] = uint64(time.Second)
		request["EpochLengthSlots"] = uint64(20000)
		request["ActiveSlotCoefficientNumerator"] = uint64(1)
		request["ActiveSlotCoefficientDenominator"] = uint64(2)
		request["RetainedCounterRows"] = uint64(40)
		request["RenewOperationalCertificates"] = true
	}
	acceptanceWriteJSON(t, input, request)
	var history acceptanceHistory
	if export || os.Getenv("UPDATE_NATIVE_RECOVERY_FIXTURE") == "1" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		command := exec.CommandContext(ctx, "go", "test", "./state", "-run", "^TestExportAcceptanceHistory$", "-count=1", "-timeout=5m")
		command.Dir = "../cardano-probabilistic-light-client-core"
		command.Env = append(os.Environ(), "CARIBIC_ACCEPTANCE_HISTORY_INPUT="+input, "CARIBIC_ACCEPTANCE_HISTORY_OUTPUT="+output)
		log, err := command.CombinedOutput()
		require.NoError(t, err, string(log))
		acceptanceReadJSON(t, output, &history)
		if !export {
			file, err := os.Create("../cardano-probabilistic-light-client-core/testdata/" + fixtureName)
			require.NoError(t, err)
			writer := gzip.NewWriter(file)
			require.NoError(t, json.NewEncoder(writer).Encode(history))
			require.NoError(t, writer.Close())
			require.NoError(t, file.Close())
		}
	} else {
		require.NoError(t, json.Unmarshal(readBoundaryGzip(t, fixtureName), &history))
	}
	// Proof values and the signed history must come from the same fixture.
	// Regenerate signed blocks instead of patching authenticated roots.
	require.Equal(t, hostRoot, history.Consensus.IbcStateRoot,
		"channel commitment encoding differs from native-recovery.json.gz, regenerate with UPDATE_NATIVE_RECOVERY_FIXTURE=1")
	loadedSnapshot, err := core.DecodePacketStateSnapshot(history.Consensus.PacketStateSnapshot)
	require.NoError(t, err)
	require.Equal(t, hostRoot, loadedSnapshot.HostRoot)
	for _, branch := range [][]*ProbabilisticBlock{history.Honest.Blocks, history.Bad.Blocks, history.Tail.Blocks} {
		for _, block := range branch {
			if expected, ok := transactions[block.Height.RevisionHeight]; ok {
				decoded, err := core.DecodeLedgerBlock(block.BlockCbor)
				require.NoError(t, err)
				require.Len(t, decoded.Transactions(), acceptanceTransactionCount(block.Height.RevisionHeight))
				expectedHash := blake2b.Sum256(expected)
				require.Equal(t, hex.EncodeToString(expectedHash[:]), decoded.Transactions()[0].Hash().String(),
					"signed transaction at height %d differs from acceptance source", block.Height.RevisionHeight)
			}
		}
	}
	// Source time is a trusted local deployment parameter. Slots and all native
	// signatures are unchanged. Host challenge periods use real committed time.
	newest := history.Honest.Blocks[len(history.Honest.Blocks)-1].Timestamp
	delta := time.Now().Add(-5*time.Minute).UnixNano() - int64(newest)
	if age := os.Getenv("CHECKPOINT_INITIAL_AGE"); age != "" {
		duration, err := time.ParseDuration(age)
		require.NoError(t, err)
		delta = time.Now().Add(-duration).UnixNano() - int64(history.Consensus.Timestamp)
	}
	history.Client.SystemStartUnixNs = uint64(int64(history.Client.SystemStartUnixNs) + delta)
	history.Client.LatestCheckpointTimestamp = uint64(int64(history.Client.LatestCheckpointTimestamp) + delta)
	history.Consensus.Timestamp = uint64(int64(history.Consensus.Timestamp) + delta)
	for _, blocks := range [][]*ProbabilisticBlock{history.Honest.Blocks, history.Bad.Blocks, history.Tail.Blocks, history.Later.Blocks} {
		for _, block := range blocks {
			block.Timestamp = uint64(int64(block.Timestamp) + delta)
		}
	}
	acceptanceWriteJSON(t, output, history)
	return history
}

// The Injective node uses its own ethsecp256k1 address. Produce native signed
// Cardano bodies containing commitments for that recipient before any node runs.
func TestExportInjectiveLifecycleHistory(t *testing.T) {
	root, receiver := os.Getenv("INJECTIVE_LIFECYCLE_FIXTURE_DIR"), os.Getenv("INJECTIVE_LIFECYCLE_RECEIVER")
	if root == "" || receiver == "" {
		t.Skip("called by the local Injective lifecycle driver")
	}
	require.NoError(t, os.MkdirAll(root, 0700))
	history := acceptanceSourceForReceiver(t, root, receiver, true)
	acceptanceExportGatewayHistory(t, root, history)
	headers := map[string]*ProbabilisticHeader{}
	for _, step := range []struct {
		name, branch    string
		trusted, anchor uint64
	}{{"baseline", "honest", 966, 967}, {"proposal", "bad", 967, 1001}, {"honest", "honest", 967, 1001}, {"replacement", "honest", 1001, 1032}, {"ordinary", "honest", 1032, 1063}, {"boundary", "honest", 1063, 1094}, {"restart", "honest", 1094, 1125}} {
		headers[step.name] = acceptanceHeader(t, history, step.branch, step.trusted, step.anchor)
	}
	acceptanceWriteJSON(t, filepath.Join(root, "headers.json"), headers)
	channelProof, _ := acceptanceProof(t, acceptanceChannelValues(t), "channelEnds/ports/transfer/channels/channel-0")
	acceptanceWriteJSON(t, filepath.Join(root, "channel-proof.json"), map[string]any{"proof": channelProof})
	for _, point := range []struct{ anchor, count uint64 }{{966, 1}, {967, 1}, {1001, 2}, {1032, 2}, {1063, 3}, {1094, 4}, {1125, 5}} {
		for sequence := uint64(1); sequence <= point.count; sequence++ {
			proof, _ := acceptanceProof(t, acceptanceLaneValuesForReceiver(t, point.count, receiver), acceptanceCommitmentKey(sequence))
			acceptanceWriteJSON(t, filepath.Join(root, fmt.Sprintf("packet-%d-%d.json", point.anchor, sequence)), map[string]any{"packet": acceptancePacketForReceiver(sequence, receiver), "proof_commitment": proof, "proof_height": NewHeight(0, point.anchor), "signer": receiver})
		}
	}
	acceptanceWriteJSON(t, filepath.Join(root, "fixture-metadata.json"), map[string]any{"receiver": receiver, "trusted_height": history.Client.LatestCheckpointHeight, "scope": "Native signed Cardano fixture bodies and headers for a disposable Injective node"})
}

func acceptanceTransactionCount(height uint64) int {
	if os.Getenv("INJECTIVE_BLOCK_BUDGET") == "1" && height == 967 {
		return 258 // The packet-state transaction and the signed pool registrations.
	}
	return 1
}

func acceptanceHeader(t *testing.T, history acceptanceHistory, branch string, trusted, anchor uint64) *ProbabilisticHeader {
	return acceptanceSourceHeader(t, history, branch, trusted, anchor, false)
}
func acceptanceSourceHeader(t *testing.T, history acceptanceHistory, branch string, trusted, anchor uint64, checkpoint bool) *ProbabilisticHeader {
	t.Helper()
	blocks, contexts := history.Honest.Blocks, history.Honest.Contexts
	if branch == "bad" {
		blocks, contexts = history.Bad.Blocks, history.Bad.Contexts
	}
	if branch == "tail" {
		blocks, contexts = history.Tail.Blocks, history.Tail.Contexts
	}
	if branch == "later" {
		blocks, contexts = history.Later.Blocks, history.Later.Contexts
	}
	h := &ProbabilisticHeader{TrustedHeight: NewHeight(0, trusted), IsCheckpoint: checkpoint}
	for _, b := range blocks {
		if b.Height.RevisionHeight <= trusted || b.Height.RevisionHeight > anchor+30 {
			continue
		}
		copy := cloneTestProbabilisticBlock(b)
		if b.Height.RevisionHeight < anchor {
			h.BridgeBlocks = append(h.BridgeBlocks, copy)
		} else if b.Height.RevisionHeight == anchor {
			h.AnchorBlock = copy
			if checkpoint {
				continue
			}
			block, err := core.DecodeLedgerBlock(b.BlockCbor)
			require.NoError(t, err)
			require.Len(t, block.Transactions(), acceptanceTransactionCount(anchor))
			h.HostStateTxHash = block.Transactions()[0].Hash().String()
		} else {
			h.DescendantBlocks = append(h.DescendantBlocks, copy)
		}
	}
	trustedEpoch := uint64(7)
	if trusted >= 1001 {
		trustedEpoch = 8
	}
	if trusted >= 1094 {
		trustedEpoch = 9
	}
	if h.AnchorBlock.Epoch > trustedEpoch {
		for _, c := range contexts {
			if c.Epoch == h.AnchorBlock.Epoch {
				h.NewEpochContext = fromCoreEpochContext(toCoreEpochContext(c))
			}
		}
	}

	return h
}

func TestExportIdleCheckpointHistory(t *testing.T) {
	root := os.Getenv("IDLE_CHECKPOINT_FIXTURE_DIR")
	if root == "" {
		t.Skip("called by the idle checkpoint acceptance driver")
	}
	require.NoError(t, os.MkdirAll(root, 0700))
	receiver := os.Getenv("INJECTIVE_LIFECYCLE_RECEIVER")
	if receiver == "" {
		receiver = acceptanceAddress("operator").String()
	}
	history := acceptanceSourceWithActivity(t, root, receiver, os.Getenv("UPDATE_NATIVE_RECOVERY_FIXTURE") != "1", true)
	acceptanceExportGatewayHistory(t, root, history)
	channelProof, _ := acceptanceProof(t, acceptanceChannelValues(t), "channelEnds/ports/transfer/channels/channel-0")
	acceptanceWriteJSON(t, filepath.Join(root, "channel-proof.json"), map[string]any{"proof": channelProof})

	headers := map[string]*ProbabilisticHeader{}
	trusted := uint64(966)
	for _, anchor := range []uint64{976, 1001, 1063, 1094, 1110, 1125} {
		headers[fmt.Sprint(anchor)] = acceptanceSourceHeader(t, history, "honest", trusted, anchor, anchor != 1125)
		if anchor == 976 {
			headers[fmt.Sprint(anchor)].DescendantBlocks = headers[fmt.Sprint(anchor)].DescendantBlocks[:24]
		}
		trusted = anchor
	}
	headers["fork"] = acceptanceSourceHeader(t, history, "bad", 976, 1001, true)
	headers["later-fork"] = acceptanceSourceHeader(t, history, "later", 1063, 1094, true)
	acceptanceWriteJSON(t, filepath.Join(root, "headers.json"), headers)
	for _, point := range []struct{ height, count uint64 }{{966, 1}, {1125, 2}} {
		for seq := uint64(1); seq <= point.count; seq++ {
			proof, _ := acceptanceProof(t, acceptanceLaneValuesForReceiver(t, point.count, receiver), acceptanceCommitmentKey(seq))
			acceptanceWriteJSON(t, filepath.Join(root, fmt.Sprintf("packet-%d-%d.json", point.height, seq)), map[string]any{"packet": acceptancePacketForReceiver(seq, receiver), "proof_commitment": proof, "proof_height": NewHeight(0, point.height), "signer": receiver})
		}
	}
}

func acceptanceExportGatewayHistory(t *testing.T, root string, history acceptanceHistory) {
	t.Helper()
	clientBytes, err := history.Client.Marshal()
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(root, "source-client.pb"), clientBytes, 0600))
	exportedBlocks := []map[string]any{}
	for _, block := range history.Honest.Blocks {
		raw, err := block.Marshal()
		require.NoError(t, err)
		exportedBlocks = append(exportedBlocks, map[string]any{"height": block.Height.RevisionHeight, "protobuf": hex.EncodeToString(raw)})
	}
	exportedContexts := []string{}
	for _, context := range history.Honest.Contexts {
		raw, err := context.Marshal()
		require.NoError(t, err)
		exportedContexts = append(exportedContexts, hex.EncodeToString(raw))
	}
	acceptanceWriteJSON(t, filepath.Join(root, "gateway-history.json"), map[string]any{"blocks": exportedBlocks, "contexts": exportedContexts})
}

// Export proofs and later signed headers without regenerating or shifting the
// source history of an already initialized native application.
func TestExportIdleCheckpointAuxiliaryProofs(t *testing.T) {
	root := os.Getenv("IDLE_CHECKPOINT_FIXTURE_DIR")
	if root == "" {
		t.Skip("called by the native checkpoint lifecycle driver")
	}
	var history acceptanceHistory
	acceptanceReadJSON(t, filepath.Join(root, "source-history.json"), &history)
	receiverBytes, err := os.ReadFile(filepath.Join(root, "operator-address.txt"))
	require.NoError(t, err)
	receiver := strings.TrimSpace(string(receiverBytes))
	key := "channelEnds/ports/transfer/channels/channel-0"
	proof, rootHash := acceptanceProof(t, acceptanceChannelValues(t), key)
	require.Equal(t, history.Consensus.IbcStateRoot, rootHash, "fixture must use this release's channel encoding")
	expected := channeltypes.NewChannel(channeltypes.TRYOPEN, channeltypes.UNORDERED, channeltypes.NewCounterparty("transfer", "channel-0"), []string{"connection-0"}, "ics20-1")
	expectedBytes, err := expected.Marshal()
	require.NoError(t, err)
	require.NoError(t, VerifyIbcStateMembership(rootHash, []byte(key), expectedBytes, proof))
	timeout := history.Consensus.Timestamp + uint64(72*time.Hour)
	data := transfer.NewFungibleTokenPacketData("inj", "1", receiver, "cardano-test-receiver", "").GetBytes()
	packet := channeltypes.NewPacket(data, 1, "transfer", "channel-0", "transfer", "channel-0", clienttypes.ZeroHeight(), timeout)
	for _, point := range []struct{ height, count uint64 }{{966, 1}, {1125, 2}} {
		key := "receipts/ports/transfer/channels/channel-0/sequences/1"
		proof, _ := acceptanceProof(t, acceptanceLaneValuesForReceiver(t, point.count, receiver), key)
		message := channeltypes.NewMsgTimeout(packet, 0, proof, clienttypes.NewHeight(0, point.height), receiver)
		acceptanceWriteJSON(t, filepath.Join(root, fmt.Sprintf("timeout-%d.json", point.height)), message)
	}
	for name, header := range map[string]*ProbabilisticHeader{
		"expired-update":    acceptanceSourceHeader(t, history, "honest", 966, 1001, true),
		"frozen-checkpoint": acceptanceSourceHeader(t, history, "honest", 1100, 1110, true),
		"late-checkpoint":   acceptanceSourceHeader(t, history, "honest", 1125, 1131, true),
	} {
		acceptanceWriteJSON(t, filepath.Join(root, name+"-header.json"), header)
	}
}
