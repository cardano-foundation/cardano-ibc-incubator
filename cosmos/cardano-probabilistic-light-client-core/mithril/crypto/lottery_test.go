package crypto

import (
	"math"
	"math/big"
	"testing"
)

func TestEarlyBreakTaylor(t *testing.T) {
	for x := -0.9; x <= 0.9; x += 0.01 { // Duyệt qua khoảng từ -0.9 đến 0.9 với bước nhảy 0.01
		exp := math.Exp(x)
		cmpN := new(big.Rat).SetFloat64(exp - 2e-10)
		cmpP := new(big.Rat).SetFloat64(exp + 2e-10)
		xDecimal := new(big.Rat).SetFloat64(x)

		if !taylorComparison(1000, cmpN, xDecimal) {
			t.Errorf("Failed for cmpN with x = %v", x)
		}
		if taylorComparison(1000, cmpP, xDecimal) {
			t.Errorf("Failed for cmpP with x = %v", x)
		}
	}
}

// mithril-stm accepts every ticket at phi=1 when the total stake is positive.
func TestZeroStakeSignerAtPhiOne(t *testing.T) {
	meter := NewMeter(nil)
	params := &StmParameters{K: 1, M: 1, PhiF: 1}
	signatures := []StmSigRegParty{{Sig: &StmSig{Indexes: []Index{0}}, RegParty: &RegParty{Stake: 0}}}
	if err := new(CoreVerifier).PreliminaryVerifyWithMeter(100, signatures, params, nil, meter); err != nil {
		t.Fatal(err)
	}
	draw := make([]byte, 64)
	if !EvLtPhiWithMeter(1, draw, 0, 100, meter) {
		t.Fatal("zero-stake ticket should win at phi=1")
	}
	if EvLtPhiWithMeter(1, draw, 0, 0, meter) {
		t.Fatal("zero total stake should be rejected")
	}
}
