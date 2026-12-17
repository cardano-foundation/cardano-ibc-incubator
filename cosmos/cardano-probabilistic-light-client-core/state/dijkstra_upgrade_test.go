//go:build cardano_dijkstra_rehearsal

package state

import (
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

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
	}, nil)
}

func TestDijkstraObservationContinuity(t *testing.T) {
	// Native history supplies both ledger formats, including full descendants.
	combined := dijkstraCheckpointFixture(t)
	combined.advanceUpgrade(t, combined.evidence.Header)

	// A relayer may already have converted the bodies to openings. Check
	// that a checkpoint taken before the fork reaches the same state.
	split := dijkstraCheckpointFixture(t)
	before := boundaryHeaderAtAnchor(t, split.evidence.Header, upgradeBase, beforeUpgrade)
	before.DescendantBlocks = before.DescendantBlocks[:DefaultThresholdDepth]
	split.advanceUpgrade(t, before)
	after := boundaryHeaderAtAnchor(t, split.evidence.Header, beforeUpgrade, afterUpgrade)
	for _, b := range append(after.BridgeBlocks, after.AnchorBlock) {
		wire, err := core.EncodeBlockOpening(b.BlockCbor)
		require.NoError(t, err)
		b.BlockCbor = wire
	}
	split.advanceUpgrade(t, after)
	require.Equal(t, combined.client, split.client)
}
