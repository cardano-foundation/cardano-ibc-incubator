//go:build !cgo || !mithril_blst

package signing

import (
	"crypto/hkdf"
	"crypto/sha256"
	"fmt"
	"math/big"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fr"
)

// SigningKey is used only to generate test fixtures.
type SigningKey struct{ secret *big.Int }

// Gen follows BLS KeyGen so fixtures are identical to the blst builds.
func Gen(ikm []byte) (*SigningKey, error) {
	if len(ikm) < 32 {
		return nil, fmt.Errorf("invalid signing key seed")
	}
	seed := make([]byte, len(ikm)+1)
	copy(seed, ikm)
	salt := sha256.Sum256([]byte("BLS-SIG-KEYGEN-SALT-"))
	for {
		okm, err := hkdf.Key(sha256.New, seed, salt[:], "\x00\x30", 48)
		if err != nil {
			return nil, err
		}
		n := new(big.Int).SetBytes(okm)
		n.Mod(n, fr.Modulus())
		if n.Sign() != 0 {
			return &SigningKey{n}, nil
		}
		salt = sha256.Sum256(salt[:])
	}
}

func (sk *SigningKey) Sign(msg []byte) *crypto.Signature {
	p, err := curve.HashToG1(msg, nil)
	if err != nil {
		panic(err)
	}
	p.ScalarMultiplication(&p, sk.secret)
	b := p.Bytes()
	s, err := new(crypto.Signature).FromBytes(b[:])
	if err != nil {
		panic(err)
	}
	return s
}
func (sk *SigningKey) VerificationKey() (*crypto.VerificationKey, error) {
	p := new(curve.G2Affine).ScalarMultiplicationBase(sk.secret)
	b := p.Bytes()
	return new(crypto.VerificationKey).FromBytes(b[:])
}
