//go:build cgo && mithril_blst

package signing

import (
	"fmt"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	blst "github.com/supranational/blst/bindings/go"
)

// SigningKey is a local certificate-generation key. It has no binary encoding.
type SigningKey struct {
	secret *blst.SecretKey
}

func Gen(ikm []byte) (*SigningKey, error) {
	secret := blst.KeyGen(ikm)
	if secret == nil {
		return nil, fmt.Errorf("invalid signing key seed")
	}
	return &SigningKey{secret: secret}, nil
}

func (sk *SigningKey) Sign(msg []byte) *crypto.Signature {
	sig, err := new(crypto.Signature).FromBytes(new(blst.P1Affine).Sign(sk.secret, msg, nil).Compress())
	if err != nil {
		panic(err)
	}
	return sig
}

func (sk *SigningKey) VerificationKey() (*crypto.VerificationKey, error) {
	key := new(blst.P2Affine).From(sk.secret)
	if key == nil {
		return nil, fmt.Errorf("invalid signing key")
	}
	return new(crypto.VerificationKey).FromBytes(key.Compress())
}
