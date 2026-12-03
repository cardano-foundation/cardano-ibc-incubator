package probabilisticcore

import (
	"bytes"
	"encoding/binary"
	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/stretchr/testify/require"
	"testing"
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
