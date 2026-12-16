package probabilistic

import (
	"encoding/hex"
	"testing"

	"github.com/stretchr/testify/require"
)

func nextSequenceRecvHex(t *testing.T, value string) []byte {
	t.Helper()
	decoded, err := hex.DecodeString(value)
	require.NoError(t, err)
	return decoded
}

func TestNextSequenceRecvRejectsInvalidEncoding(t *testing.T) {
	key := []byte("nextSequenceRecv/ports/mock/channels/channel-0")
	expected := []byte{0, 0, 0, 0, 0, 0, 0, 1}
	for name, committed := range map[string]string{
		"empty": "", "negative": "20", "bytestring": "480000000000000001",
		"text": "6131", "float": "f93c00", "boolean": "f5",
		"bignum overflow": "c249010000000000000000", "truncated": "1b01", "trailing data": "0100",
	} {
		t.Run(name, func(t *testing.T) {
			require.Error(t, verifyCardanoValueMatchesExpected(key, expected, nextSequenceRecvHex(t, committed)))
		})
	}
	for _, committed := range []byte{0xf6, 0xf7} {
		require.Error(t, verifyCardanoValueMatchesExpected(key, make([]byte, 8), []byte{committed}))
	}
	for _, length := range []int{0, 1, 7, 9} {
		require.Error(t, verifyCardanoValueMatchesExpected(key, make([]byte, length), []byte{0}))
	}
}
