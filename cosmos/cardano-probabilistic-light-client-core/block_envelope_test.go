package probabilisticcore

import (
	"bytes"
	"encoding/hex"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/stretchr/testify/require"
)

func TestBlockEnvelopeAuthenticatesPreviewBodyBytes(t *testing.T) {
	raw := previewBlockForHeaderDetection(t)
	envelope, err := DecodeBlockEnvelope(raw)
	require.NoError(t, err)
	nonce, err := hex.DecodeString("25e7ec25915768e9f511635286ab9b7bfc4b66c0ca64cd674a10a8e5d54b7ee2")
	require.NoError(t, err)
	valid, _, err := VerifyNativeHeader(envelope.Header(), nonce, 129600, 62, fullStakePraosParameters())
	require.NoError(t, err)
	require.True(t, valid)
	require.NoError(t, envelope.VerifyBodyCommitment())
	var fields []cbor.RawMessage
	_, err = cbor.Decode(raw, &fields)
	require.NoError(t, err)
	require.Equal(t, []byte(fields[0]), envelope.Header().Cbor(), "transcript must retain exact header bytes")
	for i := 1; i < 5; i++ {
		changed := append([]cbor.RawMessage(nil), fields...)
		changed[i] = []byte{0xf6} // Well-formed CBOR, but invalid as a typed body field.
		altered, err := cbor.Encode(changed)
		require.NoError(t, err)
		envelope, err := DecodeBlockEnvelope(altered)
		require.NoError(t, err)
		require.ErrorContains(t, envelope.VerifyBodyCommitment(), "body does not match")
	}
}

func TestBlockEnvelopeRejectsBoundsAndWrongShape(t *testing.T) {
	for _, raw := range [][]byte{
		bytes.Repeat([]byte{0}, MaxBlockCBORBytes+1),
		{0x84, 0, 0, 0, 0},
		{0x86, 0, 0, 0, 0, 0, 0},
		append(previewBlockForHeaderDetection(t), 0),
	} {
		_, err := DecodeBlockEnvelope(raw)
		require.Error(t, err)
	}
	raw, err := cbor.Encode([]any{make([]byte, MaxHeaderCBORBytes+1), []any{}, []any{}, map[uint64]uint64{}, []any{}})
	require.NoError(t, err)
	_, err = DecodeBlockEnvelope(raw)
	require.ErrorContains(t, err, "embedded header exceeds")
}

func TestBlockEnvelopeKeepsSupportedBlockLayouts(t *testing.T) {
	for _, name := range []string{"babbage_block.hex", "conway_block.hex", "babbage_host_state_tx_validity_block.hex"} {
		raw := readBlockFixture(t, "testdata/"+name)
		envelope, err := DecodeBlockEnvelope(raw)
		require.NoError(t, err)
		decoded, err := DecodeLedgerBlock(raw)
		require.NoError(t, err)
		require.Equal(t, decoded.Hash(), envelope.Header().Hash())
		expected, err := verifyNativeBlockBody(decoded, HeaderBodyHash(envelope.Header()))
		require.NoError(t, err)
		require.Equal(t, expected, envelope.VerifyBodyCommitment() == nil)
		// Existing CBOR decoding accepts an indefinite-length block envelope too.
		require.Equal(t, byte(0x85), raw[0])
		indefinite := append(append([]byte{0x9f}, raw[1:]...), 0xff)
		alternate, err := DecodeBlockEnvelope(indefinite)
		require.NoError(t, err)
		require.Equal(t, envelope.Header().Hash(), alternate.Header().Hash())
	}
}
