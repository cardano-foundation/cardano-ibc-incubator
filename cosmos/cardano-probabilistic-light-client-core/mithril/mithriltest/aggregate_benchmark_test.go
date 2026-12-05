package mithriltest

import (
	"crypto/sha256"
	"fmt"
	"testing"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/mithriltest/signing"
	"github.com/stretchr/testify/require"
)

// Every index wins at phi=1. Each case varies one input from the baseline.
func BenchmarkMithrilAggregate(b *testing.B) {
	for _, c := range []struct {
		name                         string
		registered, signers, indices int
	}{
		{"baseline", 32, 1, 32},
		{"more_signers", 32, 32, 32},
		{"more_indices", 32, 1, 256},
		{"deeper_proof", 256, 1, 32},
	} {
		b.Run(c.name, func(b *testing.B) {
			msg := []byte("Mithril aggregate benchmark")
			params := crypto.StmParameters{K: 1, M: 256, PhiF: 1}
			parties := make([]crypto.RegParty, c.registered)
			keys := make([]*signing.SigningKey, c.registered)
			for i := range parties {
				seed := sha256.Sum256([]byte(fmt.Sprint(i)))
				key, err := signing.Gen(seed[:])
				require.NoError(b, err)
				vk, err := key.VerificationKey()
				require.NoError(b, err)
				keys[i] = key
				parties[i] = crypto.RegParty{VerificationKey: vk, Stake: 1}
			}
			tree, err := signing.Create(parties)
			require.NoError(b, err)
			avk := crypto.StmAggrVerificationKey{MTCommitment: tree.ToCommitmentBatchCompat(), TotalStake: crypto.Stake(c.registered)}
			signed := avk.MTCommitment.ConcatWithMsg(msg)
			var aggregate crypto.StmAggrSig
			leaves := make([]uint64, c.signers)
			for i := range leaves {
				leaves[i] = uint64(i)
				sig := &crypto.StmSig{Sigma: keys[i].Sign(signed), SignerIndex: crypto.Index(i)}
				for index := i; index < c.indices; index += c.signers {
					sig.Indexes = append(sig.Indexes, crypto.Index(index))
				}
				aggregate.Signatures = append(aggregate.Signatures, crypto.StmSigRegParty{Sig: sig, RegParty: &parties[i]})
			}
			aggregate.BatchProof, err = tree.GetBatchedPath(leaves)
			require.NoError(b, err)
			var gas uint64
			for b.Loop() {
				meter := crypto.NewMeter(nil)
				if err := aggregate.VerifyWithMeter(msg, &avk, &params, meter); err != nil {
					b.Fatal(err)
				}
				gas = meter.Consumed()
			}
			b.ReportMetric(float64(gas), "gas/op")
		})
	}
}
