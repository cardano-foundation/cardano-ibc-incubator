package crypto

import (
	"encoding/hex"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAuthenticationPrecedesLottery(t *testing.T) {
	reference := loadReferenceCases(t)[0]
	require.Less(t, reference.Params.PhiF, 1.0)
	for _, failure := range []string{"membership", "signature"} {
		t.Run(failure, func(t *testing.T) {
			var avk StmAggrVerificationKey
			decodeHexJSON(t, reference.AggregateVerificationKey, &avk)
			var aggregate StmAggrSig
			decodeHexJSON(t, reference.Aggregate.MultiSignature, &aggregate)
			message, err := hex.DecodeString(reference.Message)
			require.NoError(t, err)
			params := &StmParameters{K: reference.Params.K, M: reference.Params.M, PhiF: reference.Params.PhiF}
			require.NoError(t, aggregate.Verify(message, &avk, params))

			party := aggregate.Signatures[0]
			if failure == "membership" {
				// Keep the stake within bounds but invalidate its authenticated leaf.
				require.Greater(t, avk.TotalStake, party.RegParty.Stake)
				party.RegParty.Stake++
			} else {
				// Keep genuine subgroup points but verify a different message.
				message = append(message, 0)
			}

			// Add a genuine losing index without introducing duplicate or out-of-range
			// indices. A lottery-first verifier must fail here instead of authenticating.
			used := map[Index]bool{}
			for _, signer := range aggregate.Signatures {
				for _, index := range signer.Sig.Indexes {
					used[index] = true
				}
			}
			msgp := avk.MTCommitment.ConcatWithMsg(message)
			found := false
			for index := Index(0); uint64(index) <= params.M; index++ {
				if used[index] {
					continue
				}
				ev, err := party.Sig.Sigma.Eval(msgp, index)
				require.NoError(t, err)
				if !EvLtPhi(params.PhiF, ev, party.RegParty.Stake, avk.TotalStake) {
					party.Sig.Indexes = append(party.Sig.Indexes, index)
					found = true
					break
				}
			}
			require.True(t, found, "fixture must contain an unused losing index")
			require.ErrorContains(t, party.Sig.CheckIndices(params, party.RegParty.Stake, msgp, avk.TotalStake), "lottery check failed")

			leaves := make([]RegParty, len(aggregate.Signatures))
			for i, signer := range aggregate.Signatures {
				leaves[i] = *signer.RegParty
			}
			membershipErr := avk.MTCommitment.Check(leaves, aggregate.BatchProof)
			if failure == "membership" {
				require.Error(t, membershipErr)
				require.EqualError(t, aggregate.Verify(message, &avk, params), membershipErr.Error())
			} else {
				require.NoError(t, membershipErr)
				sigs, keys, err := new(CoreVerifier).CollectSigsVks(aggregate.Signatures)
				require.NoError(t, err)
				signatureErr := new(Signature).VerifyAggregate(msgp, keys, sigs)
				require.ErrorContains(t, signatureErr, "invalid signature")
				require.EqualError(t, aggregate.Verify(message, &avk, params), signatureErr.Error())
			}
		})
	}
}
