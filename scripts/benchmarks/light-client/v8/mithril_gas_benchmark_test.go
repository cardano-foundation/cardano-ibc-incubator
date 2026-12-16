package probabilistic

import (
	"testing"

	"github.com/cosmos/cosmos-sdk/crypto/keys/ed25519"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/stretchr/testify/require"
)

func BenchmarkMithrilGasReference(b *testing.B) {
	msg := []byte("Mithril gas calibration")
	for _, c := range []struct {
		key cryptotypes.PrivKey
		gas uint64
	}{
		{ed25519.GenPrivKeyFromSecret(msg), authtypes.DefaultSigVerifyCostED25519},
		{secp256k1.GenPrivKeyFromSecret(msg), authtypes.DefaultSigVerifyCostSecp256k1},
	} {
		b.Run(c.key.Type(), func(b *testing.B) {
			pub := c.key.PubKey()
			sig, err := c.key.Sign(msg)
			require.NoError(b, err)
			for b.Loop() {
				if !pub.VerifySignature(msg, sig) {
					b.Fatal("signature rejected")
				}
			}
			b.ReportMetric(float64(c.gas), "gas/op")
		})
	}
}
