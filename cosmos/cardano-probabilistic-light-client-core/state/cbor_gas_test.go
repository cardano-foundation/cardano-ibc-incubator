package state

import (
	"bytes"
	"crypto/sha256"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestCBORDecodeChargesBeforeRejection(t *testing.T) {
	raw := []byte{0xff}
	var charges []uint64
	ctx := Context{ConsumeGas: func(n uint64, _ string) { charges = append(charges, n) }}
	_, err := decodeLedgerBlockMetered(ctx, raw)
	require.Error(t, err)
	require.Equal(t, []uint64{CBORDecodeBaseGas + CBORDecodeByteGas}, charges)
	ctx.ConsumeGas = func(uint64, string) { panic("host out of gas") }
	require.PanicsWithValue(t, "host out of gas", func() { _, _ = decodeLedgerBlockMetered(ctx, raw) })
}

func TestCBORContinuationChargesBeforeBufferValidationAndDecode(t *testing.T) {
	for _, changed := range []bool{false, true} {
		f := newSnapshotExpiryFixture(t)
		raw := []byte{0xff}
		digest := sha256.Sum256(raw)
		session := &observationSession{PendingBlock: &ProbabilisticBlock{}, PendingBody: digest[:]}
		if changed {
			raw = []byte{0xfe}
		}
		f.shared.Set(pendingBodyKey(session.Working.Scope, digest), raw)
		before := snapshotDecodeOrderStore(f.shared)
		var charged uint64
		f.ctx.ConsumeGas = func(n uint64, _ string) { charged += n }
		err := continueObservationBody(f.ctx, f.shared, f.client, session)
		require.Error(t, err)
		require.Equal(t, CBORDecodeBaseGas+CBORDecodeByteGas, charged)
		if changed {
			require.ErrorContains(t, err, "missing or changed")
		}
		require.Equal(t, before, snapshotDecodeOrderStore(f.shared))
		f.ctx.ConsumeGas = func(uint64, string) { panic("continuation out of gas") }
		require.PanicsWithValue(t, "continuation out of gas", func() { _ = continueObservationBody(f.ctx, f.shared, f.client, session) })
	}
}

func TestCBORObservationMetersEveryDecodeAndRetry(t *testing.T) {
	f := newSnapshotExpiryFixture(t)
	f.ctx.Time = time.Unix(0, int64(f.evidence.Header.DescendantBlocks[len(f.evidence.Header.DescendantBlocks)-1].Timestamp)).Add(time.Hour)
	plan, err := BuildObservationPlan(f.client, f.evidence.Header, nil, 13, 1)
	require.NoError(t, err)
	var sawBody, sawHeader bool
	for _, step := range plan.Steps {
		var scans, decodes []uint64
		f.ctx.ConsumeGas = func(n uint64, label string) {
			switch label {
			case "Cardano CBOR envelope and commitment":
				scans = append(scans, n)
			case "Cardano full body decoding":
				decodes = append(decodes, n)
			}
		}
		if step.ObservationChunk.Operation != ObservationAppendBlocks {
			runObservationStep(t, f.ctx, f.cdc, f.private, f.client, step)
			continue
		}
		session, err := loadObservationSession(f.shared, f.client, step.ObservationChunk.SessionId)
		require.NoError(t, err)
		block := step.ObservationChunk.Blocks[0]
		require.NoError(t, f.client.VerifyClientMessage(f.ctx, f.cdc, f.private, step))
		expected := 0
		if len(block.BlockCbor) > 0 {
			expected = 1
		}
		if block.Height.RevisionHeight <= session.AnchorHeight {
			sawBody = true
		} else {
			sawHeader = true
		}

		require.Len(t, decodes, expected)
		for _, n := range decodes {
			require.Equal(t, CBORDecodeBaseGas+CBORDecodeByteGas*uint64(len(block.BlockCbor)), n)
		}
		require.Equal(t, []uint64{CBORScanBaseGas + CBORScanByteGas*uint64(len(block.BlockCbor)+len(block.HeaderCbor))}, scans)
		f.client.UpdateState(f.ctx, f.cdc, f.private, step)
		scans = nil
		decodes = nil
		// Exact retries still scan the transcript, but do not decode the body again.
		require.NoError(t, f.client.VerifyClientMessage(f.ctx, f.cdc, f.private, step))
		require.Len(t, scans, 1)
		require.Empty(t, decodes)
		f.client.UpdateState(f.ctx, f.cdc, f.private, step)
	}
	require.True(t, sawBody)
	require.True(t, sawHeader)
}

func TestCBORPlannerSplitsExpensiveBatchesBeforeExecution(t *testing.T) {
	large := &ProbabilisticBlock{Height: NewHeight(0, 2), BlockCbor: bytes.Repeat([]byte{0}, MaxBlockCBORBytes)}
	small := &ProbabilisticBlock{Height: NewHeight(0, 2), BlockCbor: []byte{0xff}}
	header := &ProbabilisticBlock{Height: NewHeight(0, 2), HeaderCbor: bytes.Repeat([]byte{0}, MaxHeaderCBORBytes)}
	for _, tc := range []struct {
		blocks []*ProbabilisticBlock
		want   int
	}{
		{[]*ProbabilisticBlock{large, large, large, large}, 1},
		{[]*ProbabilisticBlock{large, header, header, header}, 4},
		{[]*ProbabilisticBlock{small, small, small, small}, 4},
	} {
		count, err := observationBlockBatchCount(tc.blocks, 4)
		require.NoError(t, err)
		require.Equal(t, tc.want, count)
		var total uint64
		for _, block := range tc.blocks[:count] {
			total += blockWitnessWorkGas(block)
		}
		require.LessOrEqual(t, total, MaxBlockDecodingWorkGas)
	}
	chunk := &ObservationChunk{Operation: ObservationAppendBlocks, SessionId: make([]byte, 32), EvidenceDigest: make([]byte, 32), Sequence: 1, Blocks: []*ProbabilisticBlock{large, large}}
	message := &ProbabilisticHeader{ObservationChunk: chunk}
	require.ErrorContains(t, message.ValidateBasic(), "bounded verification operation exceeded its metered gas envelope")
	chunk.Blocks = chunk.Blocks[:1]
	require.NoError(t, message.ValidateBasic())
	require.Less(t, blockWitnessWorkGas(large), MaxBlockDecodingWorkGas)
	require.Less(t, MaxBlockDecodingWorkGas, uint64(MaxVerificationWorkGas))
}

func TestOpeningMeteringAndPacking(t *testing.T) {
	raw := make([]byte, MaxBlockCBORBytes)
	block := &ProbabilisticBlock{OpeningCbor: raw}
	require.NoError(t, validateProbabilisticBlockWitness(block, "bridge", true))
	require.Error(t, validateProbabilisticBlockWitness(&ProbabilisticBlock{OpeningCbor: raw, BlockCbor: raw}, "anchor", true))
	require.Error(t, validateProbabilisticBlockWitness(&ProbabilisticBlock{OpeningCbor: raw, HeaderCbor: []byte{1}}, "anchor", false))
	require.Error(t, validateProbabilisticBlockWitness(&ProbabilisticBlock{OpeningCbor: make([]byte, MaxBlockCBORBytes+1)}, "anchor", true))
	var charged uint64
	ctx := Context{ConsumeGas: func(gas uint64, _ string) { charged += gas }}
	prepayBlockWitnesses(ctx, []*ProbabilisticBlock{block})
	chargeBlockDecode(ctx, raw)
	require.Equal(t, blockWitnessWorkGas(block), charged)
	require.Equal(t, blockWitnessWorkGas(&ProbabilisticBlock{BlockCbor: raw}), charged)
	n, err := observationBlockBatchCount([]*ProbabilisticBlock{block, block}, 4)
	require.NoError(t, err)
	require.Equal(t, 1, n)
}
