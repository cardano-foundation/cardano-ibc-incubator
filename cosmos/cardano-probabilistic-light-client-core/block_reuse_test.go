package probabilisticcore

import (
	"bytes"
	"testing"

	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
)

func TestDecodedBlockReusePreservesPacketChecks(t *testing.T) {
	start := snapshotStart()
	raw := snapshotBlock(t, start, []cbor.RawMessage{snapshotLaneTx(t, 0, nil, 1)})
	block, err := DecodeLedgerBlock(raw)
	require.NoError(t, err)
	lane, host, name := bytes.Repeat([]byte{0x11}, 28), bytes.Repeat([]byte{0x22}, 28), []byte("ibc_host_state")
	expected, err := AdvancePacketStateSnapshot(start, [][]byte{raw}, lane, host, name)
	require.NoError(t, err)
	actual, err := AdvancePacketStateSnapshotFromBlocks(start, []ledger.Block{block}, lane, host, name)
	require.NoError(t, err)
	require.Equal(t, expected, actual)
	inputs, names, err := PacketDependencies(raw, lane)
	require.NoError(t, err)
	reusedInputs, reusedNames, err := PacketDependenciesFromBlock(block, lane)
	require.NoError(t, err)
	require.Equal(t, inputs, reusedInputs)
	require.Equal(t, names, reusedNames)
	hash := block.Transactions()[0].Hash().String()
	body, err := ExtractHostStateTxBodyCborFromAnchorBlock(raw, hash)
	require.NoError(t, err)
	reusedBody, err := ExtractHostStateTxBodyCborFromBlock(block, hash)
	require.NoError(t, err)
	require.Equal(t, body, reusedBody)
	_, err = AdvancePacketStateSnapshotFromBlocks(actual, []ledger.Block{block}, lane, host, name)
	require.ErrorContains(t, err, "contiguous")
	var fields []cbor.RawMessage
	require.NoError(t, cbor.Unmarshal(raw, &fields))
	fields[3] = []byte{0xa1, 0, 0xa0}
	poisoned, err := cbor.Marshal(fields)
	require.NoError(t, err)
	block, err = DecodeLedgerBlock(poisoned)
	require.NoError(t, err)
	_, err = AdvancePacketStateSnapshotFromBlocks(start, []ledger.Block{block}, lane, host, name)
	require.ErrorContains(t, err, "not authenticated")
}
