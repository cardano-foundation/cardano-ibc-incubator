package state

import (
	"bytes"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/stretchr/testify/require"
)

func nodeUpgradeFixture(t *testing.T, tamper bool) *compactExpiryFixture {
	t.Helper()
	prepare := func(header *ledger.BabbageBlockHeader, fields []cbor.RawMessage) []cbor.RawMessage {
		header.Body.ProtoVersion.Major = 11
		header.Body.ProtoVersion.Minor = 1
		if header.BlockNumber() >= firstChangedBlock {
			header.Body.ProtoVersion.Minor = 3
		}
		return fields
	}
	return signedUpgradeFixture(t, prepare, func(header *ledger.BabbageBlockHeader) {
		// Rebuild the claimed hashes after changing only the signed version.
		if tamper && header.BlockNumber() == firstChangedBlock {
			header.Body.ProtoVersion.Minor = 1
		}
	})
}

func TestNodeUpgradeCheckpointContinuity(t *testing.T) {
	advance := func(f *compactExpiryFixture, target uint64) {
		t.Helper()
		base := f.client.LatestCheckpointHeight.RevisionHeight
		header := boundaryHeaderAtAnchor(t, f.evidence.Header, base, target)
		header.DescendantBlocks = header.DescendantBlocks[:DefaultThresholdDepth]
		f.advanceUpgrade(t, header)
	}
	combined := nodeUpgradeFixture(t, false)
	advance(combined, afterUpgrade)

	split := nodeUpgradeFixture(t, false)
	advance(split, beforeUpgrade)
	advance(split, afterUpgrade)
	require.Equal(t, combined.client.CheckpointReference, split.client.CheckpointReference)
	require.Equal(t, combined.client, split.client)
}

func TestNodeUpgradeRejectsUnsignedVersionChange(t *testing.T) {
	f := nodeUpgradeFixture(t, true)
	before := bytes.Clone(f.client.CheckpointReference)
	plan, err := BuildObservationPlan(f.client, f.evidence.Header, nil, uint64(len(f.evidence.Client.EpochStakeDistribution)), 4)
	require.NoError(t, err)
	for _, step := range plan.Steps {
		err = f.client.VerifyClientMessage(f.ctx, f.cdc, f.private, step)
		if err != nil {
			require.Equal(t, ObservationAppendBlocks, step.ObservationChunk.Operation)
			blocks := step.ObservationChunk.Blocks
			require.NotEmpty(t, blocks)
			require.LessOrEqual(t, blocks[0].Height.RevisionHeight, uint64(firstChangedBlock))
			require.GreaterOrEqual(t, blocks[len(blocks)-1].Height.RevisionHeight, uint64(firstChangedBlock))
			require.ErrorIs(t, err, ErrInvalidAcceptedBlock)
			require.ErrorContains(t, err, "header failed native Cardano verification")
			stored, ok := GetClientState(f.private, f.cdc)
			require.True(t, ok)
			require.Equal(t, before, stored.CheckpointReference)
			return
		}
		f.client.UpdateState(f.ctx, f.cdc, f.private, step)
	}
	t.Fatal("accepted an advertised version change without a valid signature")
}
