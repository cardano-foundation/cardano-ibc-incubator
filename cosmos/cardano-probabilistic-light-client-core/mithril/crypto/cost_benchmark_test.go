package crypto

import (
	"fmt"
	"math"
	"math/big"
	"testing"
)

// These synthetic lottery values exercise arithmetic, not signature preimages.
func BenchmarkLotteryCost(b *testing.B) {
	for _, c := range []struct {
		name         string
		phi          float64
		stake, total uint64
	}{
		{"half_phi02", .2, 1, 2},
		{"max_stake_phi02", .2, math.MaxUint64, math.MaxUint64},
		{"near_max_phi09999999", .9999999, math.MaxUint64 - 1, math.MaxUint64},
		{"tiny_stake_phi02", .2, 1, math.MaxUint64},
		{"minimum_canonical_phi", .00000003, math.MaxUint64, math.MaxUint64},
		{"maximum_canonical_phi", .99999992, math.MaxUint64 - 1, math.MaxUint64},
		{"tiny_stake_maximum_phi", .99999992, 1, math.MaxUint64},
		{"coprime_phi05", .5, math.MaxUint64 - 2, math.MaxUint64 - 1},
		{"half_phi08", .8, 1, 2},
	} {
		encode := func(n *big.Int) []byte {
			raw := n.FillBytes(make([]byte, 64))
			for i, j := 0, 63; i < j; i, j = i+1, j-1 {
				raw[i], raw[j] = raw[j], raw[i]
			}
			return raw
		}
		lottery := NewLottery(c.phi)
		// Search the decision boundary to 512 fractional bits.
		lo := new(big.Int)
		hi := new(big.Int).Lsh(big.NewInt(1), 512)
		for new(big.Int).Sub(hi, lo).Cmp(big.NewInt(1)) > 0 {
			mid := new(big.Int).Rsh(new(big.Int).Add(lo, hi), 1)
			ev := encode(mid)
			if lottery.Wins(ev, Stake(c.stake), Stake(c.total), nil) {
				lo.Set(mid)
			} else {
				hi.Set(mid)
			}
		}
		for _, v := range []struct {
			name string
			n    *big.Int
		}{
			{"zero", new(big.Int)},
			{"max", new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 512), big.NewInt(1))},
			{"near_win", lo},
			{"near_loss", hi},
		} {
			ev := encode(v.n)
			b.Run(fmt.Sprintf("%s/%s", c.name, v.name), func(b *testing.B) {
				var gas uint64
				for b.Loop() {
					meter := NewMeter(nil)
					won := lottery.Wins(ev, Stake(c.stake), Stake(c.total), meter)
					if won != (v.name == "zero" || v.name == "near_win") {
						b.Fatal("unexpected lottery result")
					}
					gas = meter.Consumed()
				}
				b.ReportMetric(float64(gas), "gas/op")
			})
		}
	}
}
