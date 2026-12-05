package probabilisticcore

import (
	"bytes"
	"encoding/binary"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/stretchr/testify/require"
)

func TestCBORLimitsRejectImpossibleStructures(t *testing.T) {
	for name, raw := range map[string][]byte{
		"bytes":    make([]byte, MaxBlockCBORBytes+1),
		"array":    binary.BigEndian.AppendUint64([]byte{0x9b}, 1<<40),
		"map":      binary.BigEndian.AppendUint64([]byte{0xbb}, 1<<40),
		"nesting":  append(bytes.Repeat([]byte{0x81}, MaxLedgerCBORNesting+1), 0),
		"trailing": {0, 0},
	} {
		t.Run(name, func(t *testing.T) {
			if err := validateBlockCBOR(raw); err == nil {
				t.Fatal("unbounded structure accepted")
			}
			if _, err := DecodeLedgerBlock(raw); err == nil {
				t.Fatal("full decoder accepted invalid input")
			}
		})
	}
}

func TestCBORLimitsPreserveSupportedShapes(t *testing.T) {
	for _, raw := range [][]byte{
		append(bytes.Repeat([]byte{0x81}, MaxLedgerCBORNesting), 0),
		append(binary.BigEndian.AppendUint32([]byte{0x9a}, MaxBlockCBORBytes-5), make([]byte, MaxBlockCBORBytes-5)...),
		{0x9f, 0xbf, 0, 0, 0xff, 0xff},
		{0xd9, 1, 3, 0xa0},
	} {
		if err := validateBlockCBOR(raw); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCBORDecodeShapeRejectsAllocationAmplifiers(t *testing.T) {
	var fields []cbor.RawMessage
	_, err := cbor.Decode(previewBlockForHeaderDetection(t), &fields)
	require.NoError(t, err)
	fields[1] = append(binary.BigEndian.AppendUint32([]byte{0x9a}, 80000), bytes.Repeat([]byte{0xa0}, 80000)...)
	raw, err := cbor.Encode(fields)
	require.NoError(t, err)
	require.LessOrEqual(t, len(raw), MaxBlockCBORBytes)
	require.ErrorContains(t, validateBlockDecodeShape(raw), "shorter than its required fields")
	_, err = DecodeLedgerBlock(raw)
	require.ErrorContains(t, err, "shorter than its required fields")
	fields[1] = []byte{0x80}
	fields[2] = []byte{0x81, 0xa0}
	raw, err = cbor.Encode(fields)
	require.NoError(t, err)
	require.ErrorContains(t, validateBlockDecodeShape(raw), "outnumber")
}

func TestDecodeLedgerBlockWithIndexedWitnesses(t *testing.T) {
	for name, era := range map[string]int{"Babbage": ledger.BlockTypeBabbage, "Conway": ledger.BlockTypeConway} {
		t.Run(name, func(t *testing.T) {
			body := map[uint]any{0: []uint{}, 1: []uint{}, 2: 1}
			if era == ledger.BlockTypeBabbage {
				// Conway removed protocol updates (field 6), so this exercises the Babbage fallback.
				body[6] = []any{map[uint]any{}, 0}
			}
			bodies := []any{body, map[uint]any{0: []uint{}, 1: []uint{}, 2: 2}}
			witness := []byte{0xa1, 0x00, 0x80}
			for encoding, indexed := range map[string]cbor.RawMessage{
				"definite":   append([]byte{0xa1, 1}, witness...),
				"indefinite": append(append([]byte{0xbf, 1}, witness...), 0xff),
			} {
				t.Run(encoding, func(t *testing.T) {
					raw, err := cbor.Encode([]any{fixtureHeader(), bodies, indexed, map[uint]any{}, []uint{}})
					require.NoError(t, err)
					block, err := DecodeLedgerBlock(raw)
					require.NoError(t, err)
					require.Equal(t, era, block.Type())
					require.Error(t, BlockDecodeFallbackCause(block))
					txs := block.Transactions()
					require.Len(t, txs, 2)
					require.Equal(t, []byte{0xa0}, txs[0].Witnesses().(interface{ Cbor() []byte }).Cbor())
					require.Equal(t, witness, txs[1].Witnesses().(interface{ Cbor() []byte }).Cbor())
				})
			}
		})
	}
}

func TestCBORDecodeShapeBoundsIndexedWitnesses(t *testing.T) {
	bodies := []any{map[uint]any{0: []uint{}, 1: []uint{}, 2: 1}}
	for _, tc := range []struct {
		name      string
		witnesses cbor.RawMessage
		want      string
	}{
		{"too many pairs", cbor.RawMessage{0xa2, 0, 0xa0, 1, 0xa0}, "outnumber"},
		{"too many indefinite pairs with the same index", cbor.RawMessage{0xbf, 0, 0xa0, 0, 0xa0, 0xff}, "outnumber"},
		{"index equals body count", cbor.RawMessage{0xa1, 1, 0xa0}, "out of range"},
		{"negative index", cbor.RawMessage{0xa1, 0x20, 0xa0}, "unsigned"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := cbor.Encode([]any{fixtureHeader(), bodies, tc.witnesses, map[uint]any{}, []uint{}})
			require.NoError(t, err)
			require.ErrorContains(t, validateBlockDecodeShape(raw), tc.want)
			_, err = DecodeLedgerBlock(raw)
			require.ErrorContains(t, err, tc.want)
		})
	}
}
