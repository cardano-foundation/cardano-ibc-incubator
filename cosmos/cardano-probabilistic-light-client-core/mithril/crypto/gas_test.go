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
func TestLotteryReuseAcrossSignersPreservesResultAndGas(t *testing.T) {
	const phi = 0.5
	lottery := NewLottery(phi)
	draw := make([]byte, 64)
	draw[63] = 0x40 // One quarter of the draw range, in little-endian order.
	for _, tc := range []struct {
		stake Stake
		wins  bool
	}{{4, true}, {1, false}, {3, true}} {
		standalone := NewMeter(nil)
		require.Equal(t, tc.wins, EvLtPhiWithMeter(phi, draw, tc.stake, 4, standalone))
		shared := NewMeter(nil)
		require.Equal(t, tc.wins, lottery.Wins(draw, tc.stake, 4, shared))
		require.Equal(t, standalone.Consumed(), shared.Consumed())
	}
}
