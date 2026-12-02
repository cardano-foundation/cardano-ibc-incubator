package probabilistic

import (
	"testing"

	sdked "github.com/cosmos/cosmos-sdk/crypto/keys/ed25519"
	sdksecp "github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
)

// BenchmarkCBORGasReference measures the SDK algorithms at their default gas
// prices. Those prices are a comparison baseline, not Injective's configuration.
func BenchmarkCBORGasReference(b *testing.B) {
	msg := []byte("Cardano CBOR gas comparison")
	ed := sdked.GenPrivKeyFromSecret([]byte("deterministic benchmark key"))
	secp := sdksecp.GenPrivKeyFromSecret([]byte("deterministic benchmark key"))
	edsig, err := ed.Sign(msg)
	if err != nil {
		b.Fatal(err)
	}
	secpsig, err := secp.Sign(msg)
	if err != nil {
		b.Fatal(err)
	}
	b.Run("ed25519", func(b *testing.B) {
		pub := ed.PubKey()
		defer b.ReportMetric(float64(authtypes.DefaultSigVerifyCostED25519), "gas/op")
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if !pub.VerifySignature(msg, edsig) {
				b.Fatal("signature rejected")
			}
		}
	})
	b.Run("secp256k1", func(b *testing.B) {
		pub := secp.PubKey()
		defer b.ReportMetric(float64(authtypes.DefaultSigVerifyCostSecp256k1), "gas/op")
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if !pub.VerifySignature(msg, secpsig) {
				b.Fatal("signature rejected")
			}
		}
	})
}
