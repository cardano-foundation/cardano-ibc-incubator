package state

import (
	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/stretchr/testify/require"
	"strings"
	"testing"
)

func TestInvestigationTranscriptDecodesBeforeWitnessBound(t *testing.T) {
	raw, err := cbor.Encode([]any{[]any{}, make([]byte, 150000)})
	require.NoError(t, err)
	block := &ProbabilisticBlock{Height: NewHeight(0, 2), Hash: strings.Repeat("0", 64), BlockCbor: raw}
	header := &ProbabilisticHeader{ObservationChunk: &ObservationChunk{Operation: ObservationAppendBlocks, SessionId: make([]byte, 32), EvidenceDigest: make([]byte, 32), Sequence: 1, Blocks: []*ProbabilisticBlock{block}}}
	require.NoError(t, header.ValidateBasic())
	_, err = operationDigest(header)
	require.NoError(t, err)
	_, err = observationSegmentCommitment(header.ObservationChunk, 1)
	require.NoError(t, err)
	require.ErrorContains(t, validateProbabilisticBlockWitness(block, "staged", false), "capacity bound")
	t.Logf("%d-byte witness reaches transcript CBOR decoding before the %d-byte witness check", len(raw), MaxBlockCBORBytes)
}
func TestInvestigationInvalidCBORDoesNotReachNativeGasCharge(t *testing.T) {
	var charged uint64
	ctx := Context{ConsumeGas: func(g uint64, _ string) { charged += g }}
	session := &observationSession{AnchorHeight: 1}
	block := &ProbabilisticBlock{Height: NewHeight(0, 1), BlockCbor: []byte{0xff}}
	err := appendObservationBlock(ctx, nil, &ClientState{}, session, block)
	require.Error(t, err)
	require.Zero(t, charged)
	t.Logf("decode rejected before any explicit native verification gas: %v", err)
}
