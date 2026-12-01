package crypto

import (
	"math"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLotteryStakeBounds(t *testing.T) {
	for _, phi := range []float64{0.2, math.Nextafter(1, 0), 1} {
		for _, test := range []struct {
			name         string
			stake, total Stake
		}{
			{"zero signer", 0, 100},
			{"zero total", 1, 0},
			{"both zero", 0, 0},
			{"signer above total", 101, 100},
			{"maximum signer above total", Stake(math.MaxUint64), 100},
		} {
			t.Run(test.name, func(t *testing.T) {
				require.False(t, EvLtPhi(phi, make([]byte, 64), test.stake, test.total), "phi=%v", phi)
			})
		}
		// Positive boundary shares remain valid, including values above MaxInt64.
		for _, stake := range []Stake{1, 100, Stake(math.MaxUint64)} {
			require.True(t, EvLtPhi(phi, make([]byte, 64), stake, stake), "phi=%v stake=%d", phi, stake)
		}
	}
}

func TestPreliminaryVerificationRejectsInvalidStakeBeforeLottery(t *testing.T) {
	for _, test := range []struct {
		name         string
		stake, total Stake
		message      string
	}{
		{"zero signer", 0, 100, "signer stake"},
		{"signer above total", 101, 100, "signer stake"},
		{"maximum signer above total", Stake(math.MaxUint64), 100, "signer stake"},
		{"zero total", 1, 0, "total stake"},
	} {
		t.Run(test.name, func(t *testing.T) {
			// A nil signature would panic if verification reached lottery evaluation.
			// Empty indices also cannot bypass validation of a registered signer leaf.
			for _, indices := range [][]Index{{0}, nil} {
				signatures := []StmSigRegParty{{Sig: &StmSig{Indexes: indices}, RegParty: &RegParty{Stake: test.stake}}}
				err := new(CoreVerifier).PreliminaryVerify(test.total, signatures, &StmParameters{M: 1, K: 0, PhiF: 1}, nil)
				require.ErrorContains(t, err, test.message)
			}
		})
	}
}
