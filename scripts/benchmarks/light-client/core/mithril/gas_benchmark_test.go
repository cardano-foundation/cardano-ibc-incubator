package mithril

import (
	"fmt"
	"testing"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
)

func BenchmarkMithrilCertificate(b *testing.B) {
	for _, epoch := range []uint64{660, 661, 671} {
		b.Run(fmt.Sprintf("mainnet_%d", epoch), func(b *testing.B) {
			anchor, certificates := gasFixture(b, epoch)
			var gas uint64
			for b.Loop() {
				meter := crypto.NewMeter(nil)
				_, _, err := VerifyCertificatesWithMeter(anchor, certificates, meter)
				if err != nil {
					b.Fatal(err)
				}
				gas = meter.Consumed()
			}
			b.ReportMetric(float64(gas), "gas/op")
		})
	}
}
