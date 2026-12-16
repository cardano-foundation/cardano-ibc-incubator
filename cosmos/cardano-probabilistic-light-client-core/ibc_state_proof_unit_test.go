package probabilisticcore

import (
	"testing"

	ics23 "github.com/cosmos/ics23/go"
	"github.com/stretchr/testify/require"
)

func TestMalformedProofsFailWithoutPanicking(t *testing.T) {
	for _, data := range []string{"", "null", "{}", `{"proofs":[]}`, `{"proofs":[null]}`, `{"proofs":[{"exist":{"key":"zz"}}]}`, `{"proofs":[{"exist":{},"nonexist":{}}]}`, `{"proofs":[{"exist":{}},{"exist":{}}]}`} {
		_, err := DecodeJSONExistenceProof([]byte(data))
		require.Error(t, err)
		_, err = DecodeJSONNonExistenceProof([]byte(data))
		require.Error(t, err)
	}
	require.Error(t, VerifyIbcStateMembershipWithExistenceProof(make([]byte, 32), nil, nil, &ics23.ExistenceProof{}, nil))
	require.Error(t, VerifyIbcStateMembershipWithExistenceProof(nil, nil, []byte{1}, nil, nil))
	require.Error(t, VerifyIbcStateNonMembershipWithNonExistenceProof(nil, nil, nil))
	require.Error(t, VerifyIbcStateNonMembershipWithNonExistenceProof(nil, nil, &ics23.NonExistenceProof{}))
}
