package crypto

import (
	"math"
	"math/big"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestTaylorStopsInsideTheLoopWhenBudgetRunsOut(t *testing.T) {
	meter := NewMeter(nil)
	meter.Charge(VerificationGasLimit - 40)
	require.PanicsWithValue(t, ErrVerificationBudget, func() {
		taylorComparisonWithMeter(1000, big.NewRat(3, 2), big.NewRat(1, 2), meter)
	})
	require.Greater(t, meter.Consumed(), VerificationGasLimit)
}
func TestMithrilMeterNeverWrapsItsBudget(t *testing.T) {
	meter := NewMeter(nil)
	meter.Charge(1)
	require.PanicsWithValue(t, ErrVerificationBudget, func() { meter.Charge(math.MaxUint64) })
	require.Equal(t, uint64(1), meter.Consumed())
}
func TestLotteryCacheDoesNotChangeGas(t *testing.T) {
	// The protocol charge covers cold log setup regardless of process cache state.
	phi := .7000001
	var totals []uint64
	for i := 0; i < 2; i++ {
		meter := NewMeter(nil)
		require.True(t, EvLtPhiWithMeter(phi, make([]byte, 64), 1, 2, meter))
		totals = append(totals, meter.Consumed())
	}
	require.Equal(t, totals[0], totals[1])
}
