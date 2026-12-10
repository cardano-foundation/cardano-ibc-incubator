package crypto_test

import (
	"testing"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/mithriltest/signing"
	"github.com/stretchr/testify/assert"
)

var (
	Const16Bytes = []byte{
		0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
	}

	Const32Bytes = []byte{
		0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
		16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
	}

	Const64Bytes = []byte{
		0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
		16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
		32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
		48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
	}
)

func generateIkmByIndex(idx uint64) []byte {
	ikm := append([]byte(nil), Const32Bytes...)
	ikm[0] = byte(idx)
	return ikm
}

func generateSigningKeys(t *testing.T, len uint64) []*signing.SigningKey {
	sks := []*signing.SigningKey{}
	for i := 0; i < int(len); i++ {
		ikm := generateIkmByIndex(uint64(i))

		sk, err := signing.Gen(ikm)
		sks = append(sks, sk)
		assert.NoError(t, err, "generate signing key should be success")
	}
	return sks
}

func generateVks(t *testing.T, len uint64) ([]*signing.SigningKey, []*crypto.VerificationKey) {
	sks := generateSigningKeys(t, len)

	vks := []*crypto.VerificationKey{}

	for i := 0; i < int(len); i++ {
		vk, err := sks[i].VerificationKey()
		assert.NoError(t, err, "generate verification key from signing key should be success")

		vks = append(vks, vk)
	}
	return sks, vks
}

func generateSignatures(t *testing.T, len uint64) ([]*signing.SigningKey, []*crypto.VerificationKey, []*crypto.Signature) {
	sks, vks := generateVks(t, len)

	sigs := []*crypto.Signature{}
	for i := 0; i < int(len); i++ {
		sigs = append(sigs, sks[i].Sign(Const64Bytes))
	}
	return sks, vks, sigs
}
