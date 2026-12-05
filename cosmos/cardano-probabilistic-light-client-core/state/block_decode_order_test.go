package state

import (
	"bytes"
	"strings"
	"testing"
	"time"

	storetypes "cosmossdk.io/store/types"
	"github.com/blinklabs-io/gouroboros/cbor"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/stretchr/testify/require"
)

func TestObservationAuthenticatesBeforeTypedBodyDecode(t *testing.T) {
	for _, scenario := range []string{"invalid header", "changed body", "valid block"} {
		t.Run(scenario, func(t *testing.T) {
			f := newSnapshotExpiryFixture(t)
			f.ctx.Time = time.Unix(0, int64(f.evidence.Header.DescendantBlocks[len(f.evidence.Header.DescendantBlocks)-1].Timestamp)).Add(time.Hour)
			plan, err := BuildObservationPlan(f.client, f.evidence.Header, nil, 13, 1)
			require.NoError(t, err)
			var step *ProbabilisticHeader
			for _, candidate := range plan.Steps {
				if candidate.ObservationChunk.Operation == ObservationAppendBlocks {
					step = candidate
					break
				}
				runObservationStep(t, f.ctx, f.cdc, f.private, f.client, candidate)
			}
			require.NotNil(t, step)
			block := step.ObservationChunk.Blocks[0]
			if scenario != "valid block" {
				var fields []cbor.RawMessage
				_, err = cbor.Decode(block.BlockCbor, &fields)
				require.NoError(t, err)
				// A well-formed CBOR map is not a valid invalid-transaction array. A full
				// decoder rejects it, so the error below distinguishes execution order.
				fields[4] = []byte{0xa0}
				if scenario == "invalid header" {
					var header []cbor.RawMessage
					_, err = cbor.Decode(fields[0], &header)
					require.NoError(t, err)
					header[1], err = cbor.Encode(make([]byte, 448))
					require.NoError(t, err)
					fields[0], err = cbor.Encode(header)
					require.NoError(t, err)
				}
				block.BlockCbor, err = cbor.Encode(fields)
				require.NoError(t, err)
				envelope, err := core.DecodeBlockEnvelope(block.BlockCbor)
				require.NoError(t, err)
				block.Hash = envelope.Header().Hash().String()
				_, err = core.DecodeLedgerBlock(block.BlockCbor)
				require.Error(t, err)
				// A submitter chooses its transcript at begin. Represent its commitment
				// to these poisoned bytes without letting the offchain planner decode them.
				session, err := loadObservationSession(f.shared, f.client, step.ObservationChunk.SessionId)
				require.NoError(t, err)
				session.InputDigest, err = observationSegmentCommitment(step.ObservationChunk, session.AnchorHeight)
				require.NoError(t, err)
				require.NoError(t, saveObservationSession(f.shared, f.client, step.ObservationChunk.SessionId, session))
			}
			before := snapshotDecodeOrderStore(f.shared)
			var gas uint64
			f.ctx.ConsumeGas = func(amount uint64, _ string) { gas += amount }
			err = f.client.VerifyClientMessage(f.ctx, f.cdc, f.private, step)
			scanGas := NativeBlockVerificationGas + CBORScanBaseGas + CBORScanByteGas*uint64(len(block.BlockCbor))
			if scenario == "valid block" {
				require.Greater(t, gas, scanGas)
			} else {
				require.Equal(t, scanGas, gas)
			}
			switch scenario {
			case "invalid header":
				require.ErrorContains(t, err, "header failed native Cardano verification")
				require.Equal(t, before, snapshotDecodeOrderStore(f.shared))
			case "changed body":
				require.ErrorIs(t, err, ErrInvalidAcceptedBlock)
				require.ErrorContains(t, err, "body does not match the authenticated header commitment")
				require.Equal(t, before, snapshotDecodeOrderStore(f.shared))
			default:
				require.NoError(t, err)
				f.client.UpdateState(f.ctx, f.cdc, f.private, step)
			}
		})
	}
}

func snapshotDecodeOrderStore(store storetypes.KVStore) map[string]string {
	result := map[string]string{}
	iterator := store.Iterator(nil, nil)
	defer iterator.Close()
	for ; iterator.Valid(); iterator.Next() {
		result[string(bytes.Clone(iterator.Key()))] = string(bytes.Clone(iterator.Value()))
	}
	return result
}

func TestObservationRejectsOversizedWitnessBeforeTranscriptParsing(t *testing.T) {
	for _, block := range []*ProbabilisticBlock{
		{Height: NewHeight(0, 2), Hash: strings.Repeat("0", 64), BlockCbor: make([]byte, MaxBlockCBORBytes+1)},
		{Height: NewHeight(0, 2), Hash: strings.Repeat("0", 64), HeaderCbor: make([]byte, MaxHeaderCBORBytes+1)},
	} {
		header := &ProbabilisticHeader{ObservationChunk: &ObservationChunk{Operation: ObservationAppendBlocks, SessionId: make([]byte, 32), EvidenceDigest: make([]byte, 32), Sequence: 1, Blocks: []*ProbabilisticBlock{block}}}
		require.ErrorContains(t, header.ValidateBasic(), "capacity bound")
	}
}

func TestObservationPrepaysParsingEvenForInvalidTranscript(t *testing.T) {
	f := newSnapshotExpiryFixture(t)
	header := &ProbabilisticHeader{ObservationChunk: &ObservationChunk{Operation: ObservationAppendBlocks, SessionId: make([]byte, 32), EvidenceDigest: make([]byte, 32), Sequence: 1, Blocks: []*ProbabilisticBlock{{Height: NewHeight(0, 2), BlockCbor: []byte{0xff}}}}}
	var charged uint64
	f.ctx.ConsumeGas = func(amount uint64, _ string) { charged += amount }
	require.Error(t, f.client.VerifyClientMessage(f.ctx, f.cdc, f.private, header))
	require.Equal(t, NativeBlockVerificationGas+CBORScanBaseGas+CBORScanByteGas, charged)
	sentinel := "out of gas before parsing"
	f.ctx.ConsumeGas = func(uint64, string) { panic(sentinel) }
	require.PanicsWithValue(t, sentinel, func() { _ = f.client.VerifyClientMessage(f.ctx, f.cdc, f.private, header) })
}
