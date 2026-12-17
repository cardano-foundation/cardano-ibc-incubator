//go:build cardano_dijkstra_rehearsal

package state

import (
	"bytes"
	"encoding/hex"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/kes"
	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

// Keep the entire update in epoch 7. The first checkpoint's settlement
// descendants all precede the first changed block.
const (
	upgradeBase       = 904
	beforeUpgrade     = 909
	firstChangedBlock = beforeUpgrade + DefaultThresholdDepth + 1
	afterUpgrade      = firstChangedBlock + 5
)

// Reuse the multi-pool fixture's VRF proofs, slots and transaction bodies.
// Changing the body commitment changes the signed bytes and every
// subsequent parent hash. Only the deterministic fixture keys can sign them.
func signedUpgradeFixture(t *testing.T, prepare func(*ledger.BabbageBlockHeader, []cbor.RawMessage) []cbor.RawMessage) *compactExpiryFixture {
	t.Helper()
	evidence := savedNativeBoundary(t, "limit")
	h := evidence.Header
	h.NewEpochContext = nil
	keys := make(map[string]*kes.SecretKey)
	for i := range evidence.Client.EpochStakeDistribution {
		key, public, err := kes.KeyGen(6, bytes.Repeat([]byte{byte(i + 41)}, 32))
		require.NoError(t, err)
		keys[string(public)] = key
	}
	blocks := h.BridgeBlocks[:afterUpgrade+DefaultThresholdDepth-upgradeBase]
	require.Equal(t, uint64(upgradeBase), evidence.Client.LatestCheckpointHeight.RevisionHeight)
	previous := evidence.Client.LatestCheckpointBlockHash
	for _, block := range blocks {
		require.Equal(t, evidence.Client.CurrentEpoch, block.Epoch)
		var fields []cbor.RawMessage
		_, err := cbor.DecodeExact(block.BlockCbor, &fields)
		require.NoError(t, err)
		header, err := ledger.NewBabbageBlockHeaderFromCbor(fields[0])
		require.NoError(t, err)
		prev, err := hex.DecodeString(previous)
		require.NoError(t, err)
		header.Body.PrevHash = ledger.NewBlake2b256(prev)
		fields = prepare(header, fields)
		key := keys[string(header.Body.OpCert.HotVkey)]
		require.NotNil(t, key)
		body, err := cbor.Encode(header.Body)
		require.NoError(t, err)
		header.Signature, err = kes.Sign(key, 0, body)
		require.NoError(t, err)
		fields[0], err = cbor.Encode(header)
		require.NoError(t, err)
		block.BlockCbor, err = cbor.Encode(fields)
		require.NoError(t, err)
		signed, err := ledger.NewBabbageBlockHeaderFromCbor(fields[0])
		require.NoError(t, err)
		block.Hash = signed.Hash().String()
		previous = block.Hash
	}
	h.BridgeBlocks = blocks[:afterUpgrade-upgradeBase-1]
	h.AnchorBlock = blocks[afterUpgrade-upgradeBase-1]
	h.DescendantBlocks = blocks[afterUpgrade-upgradeBase:]
	f := newCheckpointFixture(t, evidence)
	f.ctx.Time = time.Unix(0, int64(blocks[len(blocks)-1].Timestamp)).Add(time.Hour)
	return f
}

// Keep the advertised version fixed across the commitment change, as in
// the captured fork. The local fixture only changes the authenticated body.
func dijkstraCheckpointFixture(t *testing.T) *compactExpiryFixture {
	t.Helper()
	return signedUpgradeFixture(t, func(header *ledger.BabbageBlockHeader, fields []cbor.RawMessage) []cbor.RawMessage {
		header.Body.ProtoVersion.Major = 12
		if header.BlockNumber() < firstChangedBlock {
			return fields
		}
		body := cbor.RawMessage{0x83, 0x80, 0xf6, 0xf6}
		hash := blake2b.Sum256(body)
		header.Body.BlockBodyHash = ledger.NewBlake2b256(hash[:])
		header.Body.BlockBodySize = uint64(len(body))
		return []cbor.RawMessage{nil, body}
	})
}

func TestDijkstraObservationContinuity(t *testing.T) {
	advance := func(f *compactExpiryFixture, h *ProbabilisticHeader) {
		t.Helper()
		plan := f.stage(t, h, nil)
		runObservationStep(t, f.ctx, f.cdc, f.private, f.client, f.activation(t, plan))
		client, ok := GetClientState(f.private, f.cdc)
		require.True(t, ok)
		require.Equal(t, h.AnchorBlock.Hash, client.LatestCheckpointBlockHash)
		require.Equal(t, f.client.StorageNamespace, client.StorageNamespace)
		f.client = client
	}

	// Native history supplies both ledger formats, including full descendants.
	combined := dijkstraCheckpointFixture(t)
	advance(combined, combined.evidence.Header)

	// A relayer may already have converted the bodies to openings. Check
	// that a checkpoint taken before the fork reaches the same state.
	split := dijkstraCheckpointFixture(t)
	before := boundaryHeaderAtAnchor(t, split.evidence.Header, upgradeBase, beforeUpgrade)
	before.DescendantBlocks = before.DescendantBlocks[:DefaultThresholdDepth]
	advance(split, before)
	after := boundaryHeaderAtAnchor(t, split.evidence.Header, beforeUpgrade, afterUpgrade)
	for _, b := range append(after.BridgeBlocks, after.AnchorBlock) {
		wire, err := core.EncodeBlockOpening(b.BlockCbor)
		require.NoError(t, err)
		b.BlockCbor = wire
	}
	advance(split, after)
	require.Equal(t, combined.client, split.client)
}
