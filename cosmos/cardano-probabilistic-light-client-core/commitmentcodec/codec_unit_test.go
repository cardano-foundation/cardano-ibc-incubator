package commitmentcodec

import (
	"encoding/hex"
	"testing"

	gogotypes "github.com/cosmos/gogoproto/types"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
)

func TestChannelHopsAreOrderedAndFeaturesHaveNoSeparatorAmbiguity(t *testing.T) {
	channel := ChannelDatum{State: cbor.Tag{Number: 124, Content: []any{}}, Ordering: cbor.Tag{Number: 122, Content: []any{}}, ConnectionHops: [][]byte{[]byte("a"), []byte("b")}}
	require.Error(t, channel.Compare(ChannelValue{State: 3, Ordering: 1, ConnectionHops: []string{"b", "a"}}))
	connection := ConnectionEndDatum{State: cbor.Tag{Number: 121, Content: []any{}}, Versions: []VersionDatum{{Features: [][]byte{[]byte("a,b"), []byte("c")}}}}
	require.Error(t, connection.Compare(ConnectionEndValue{Versions: []ConnectionVersionValue{{Features: []string{"a", "b,c"}}}}))
}

func TestExpectedAnyPreservesConcreteClientValues(t *testing.T) {
	const typeURL = "/ibc.lightclients.tendermint.v1.ClientState"
	// Concrete ClientState: chain_id='/chain', trust_level=1/3 and duration=1.
	concrete := []byte{0x0a, 6, '/', 'c', 'h', 'a', 'i', 'n', 0x12, 4, 8, 1, 16, 3, 0x1a, 2, 8, 1}
	decoded, err := ExpectedTendermintValue(concrete, typeURL)
	require.NoError(t, err)
	require.Equal(t, concrete, decoded)
	wrapped, err := (&gogotypes.Any{TypeUrl: typeURL, Value: concrete}).Marshal()
	require.NoError(t, err)
	decoded, err = ExpectedTendermintValue(wrapped, typeURL)
	require.NoError(t, err)
	require.Equal(t, concrete, decoded)
	_, err = ExpectedTendermintValue(wrapped, "/wrong.ClientState")
	require.Error(t, err)
}

func TestEnvelopesCannotNameUnenvelopedCodecs(t *testing.T) {
	for name, committed := range map[string]string{
		"legacy8":         "d87a9f0040ff",
		"upgrade path 9":  "d87a9f0140ff",
		"missing payload": "d87a9f02ff",
		"empty":           "d87a80",
		"bytes codec":     "d87a9f410240ff",
		"extra field":     "d87a9f024040ff",
	} {
		t.Run(name, func(t *testing.T) {
			data, err := hex.DecodeString(committed)
			require.NoError(t, err)
			require.ErrorIs(t, RequireSupportedCodec(data), ErrUnsupportedCodec)
		})
	}
}
