package cardanodatum

import (
	"testing"

	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
)

func TestNullaryConstructorRejectsMalformedValues(t *testing.T) {
	for _, value := range []any{nil, false, uint64(121), cbor.Tag{Number: 120, Content: []any{}}, cbor.Tag{Number: 123, Content: []any{}}, cbor.Tag{Number: 121}, cbor.Tag{Number: 121, Content: []any{1}}} {
		_, err := DecodeNullaryConstructor(value, 1)
		require.Error(t, err)
	}
}
