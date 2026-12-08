package mithril

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	"github.com/stretchr/testify/require"
)

func gasFixture(t testing.TB, epoch uint64) (Anchor, []string) {
	raw := readFixture(t, fmt.Sprintf("mainnet-epoch-%d-certificate.json.gz", epoch))
	var c certificateJSON
	require.NoError(t, json.Unmarshal(raw, &c))
	p := c.Metadata.Parameters
	ph, err := ProtocolParametersHash(p.K, p.M, p.PhiF)
	require.NoError(t, err)
	return Anchor{Epoch: epoch, AggregateVerificationKey: c.AggregateVerificationKey, ProtocolParametersHash: ph}, []string{string(raw)}
}
func TestMeteredMainnetCertificateAndExecutionReuse(t *testing.T) {
	anchor, certificates := gasFixture(t, 671)
	expected, roots, err := VerifyCertificates(anchor, certificates)
	require.NoError(t, err)
	var used uint64
	cache := NewVerificationCache(func(g uint64, _ string) {
		used += g
		if used > 15_000_000 {
			panic("transaction out of gas")
		}
	})
	for i := 0; i < 3; i++ {
		next, got, err := cache.Verify(anchor, certificates)
		require.NoError(t, err)
		require.Equal(t, expected, next)
		require.Equal(t, roots, got)
		got[0].MerkleRoot = "caller mutation"
	}
	require.Greater(t, used, uint64(11_000_000))
	require.Less(t, used, uint64(13_000_000), "three independent verifications would exceed this budget")
}
func TestVerificationCacheBindsAllInputsAndChargesHost(t *testing.T) {
	anchor, certificates := gasFixture(t, 671)
	var used uint64
	cache := NewVerificationCache(func(g uint64, _ string) { used += g })
	_, _, err := cache.Verify(anchor, certificates)
	require.NoError(t, err)
	first := used
	changed := anchor
	changed.ProtocolParametersHash = "changed"
	_, _, err = cache.Verify(changed, certificates)
	require.Error(t, err)
	// Equivalent JSON still changes the signed message input bytes and must pay
	// for fresh verification, rather than inherit an unrelated cached result.
	certificates[0] += " "
	_, _, err = cache.Verify(anchor, certificates)
	require.NoError(t, err)
	require.Greater(t, used-first, uint64(11_000_000))
	for i := 0; i < 2; i++ {
		certificates[0] += " "
		_, _, err = cache.Verify(anchor, certificates)
		require.NoError(t, err)
	}
	require.Greater(t, used, crypto.VerificationGasLimit)
}
func TestMithrilHostGasPanicsAreNotInvalidCertificateErrors(t *testing.T) {
	anchor, certificates := gasFixture(t, 671)
	sentinel := &struct{ reason string }{"host out of gas"}
	consume := func(uint64, string) { panic(sentinel) }
	require.PanicsWithValue(t, sentinel, func() { _, _, _ = VerifyCertificatesWithMeter(anchor, certificates, crypto.NewMeter(consume)) })
	require.PanicsWithValue(t, sentinel, func() { _, _, _ = NewVerificationCache(consume).Verify(anchor, certificates) })
	// Reach host exhaustion inside BLS decoding, after the outer JSON charge.
	used := uint64(0)
	require.PanicsWithValue(t, sentinel, func() {
		_, _, _ = VerifyCertificatesWithMeter(anchor, certificates, crypto.NewMeter(func(g uint64, _ string) {
			used += g
			if used > 1_000_000 {
				panic(sentinel)
			}
		}))
	})
}
func TestMithrilBudgetStopsBeforeParsing(t *testing.T) {
	meter := crypto.NewMeter(nil)
	meter.Charge(crypto.VerificationGasLimit - 1)
	_, _, err := VerifyCertificateWithMeter(Anchor{}, []byte("not JSON"), meter)
	require.ErrorIs(t, err, crypto.ErrVerificationBudget)
}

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
