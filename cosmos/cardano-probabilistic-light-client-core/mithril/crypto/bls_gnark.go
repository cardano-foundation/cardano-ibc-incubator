//go:build !cgo || !mithril_blst

package crypto

import (
	"fmt"
	"slices"

	"github.com/consensys/gnark-crypto/ecc"
	curve "github.com/consensys/gnark-crypto/ecc/bls12-381"
	"github.com/consensys/gnark-crypto/ecc/bls12-381/fr"
)

// Preserve the shared wire API across builds.
type BlstSig struct{ curve.G1Affine }
type BlstVk struct{ curve.G2Affine }

func (p *BlstSig) Compress() []byte {
	b := p.Bytes()
	return b[:]
}

func (p *BlstVk) Compress() []byte {
	b := p.Bytes()
	return b[:]
}

func decodeKey(b []byte) *BlstVk {
	p := new(BlstVk)
	if _, err := p.SetBytes(b); err != nil || p.IsInfinity() {
		return nil
	}
	return p
}

func decodeSig(b []byte) *BlstSig {
	p := new(BlstSig)
	if _, err := p.SetBytes(b); err != nil || p.IsInfinity() {
		return nil
	}
	return p
}

func validSignature(s *Signature, vk *VerificationKey, msg []byte) bool {
	if vk.IsInfinity() {
		return false
	}
	// Mithril hashes the message to G1 with an empty domain separation tag.
	h, err := curve.HashToG1(msg, nil)
	if err != nil {
		return false
	}
	_, _, _, g := curve.Generators()
	var neg curve.G1Affine
	neg.Neg(&s.G1Affine)
	// The BLS equation is e(-sig, g) * e(H(msg), vk) = 1.
	ok, err := curve.PairingCheck([]curve.G1Affine{neg, h}, []curve.G2Affine{g, vk.G2Affine})
	return err == nil && ok
}

func weightedAggregate(vks []*VerificationKey, sigs []*Signature, weights []byte) (*VerificationKey, *Signature, error) {
	scalars := make([]fr.Element, len(sigs))
	keys := make([]curve.G2Affine, len(vks))
	points := make([]curve.G1Affine, len(sigs))
	for i := range sigs {
		// blst reads weights little-endian. gnark's SetBytes reads big-endian.
		var scalar [16]byte
		copy(scalar[:], weights[i*16:])
		slices.Reverse(scalar[:])
		scalars[i].SetBytes(scalar[:])
		keys[i] = vks[i].G2Affine
		points[i] = sigs[i].G1Affine
	}
	vk, sig := new(BlstVk), new(BlstSig)
	config := ecc.MultiExpConfig{NbTasks: 1}
	if _, err := vk.MultiExp(keys, scalars, config); err != nil {
		return nil, nil, err
	}
	if _, err := sig.MultiExp(points, scalars, config); err != nil {
		return nil, nil, err
	}
	return &VerificationKey{vk}, &Signature{sig}, nil
}

func (s *Signature) BatchVerifyAggregates(msgs [][]byte, vks []*VerificationKey, sigs []*Signature) error {
	if len(msgs) == 0 || len(vks) != len(msgs) {
		return fmt.Errorf("invalid aggregate verification")
	}
	_, _, _, g := curve.Generators()
	keys := []curve.G2Affine{g}
	var sum curve.G1Jac
	for _, sig := range sigs {
		sum.AddMixed(&sig.G1Affine)
	}
	var neg curve.G1Affine
	neg.FromJacobian(&sum).Neg(&neg)
	points := []curve.G1Affine{neg}
	for i, msg := range msgs {
		if vks[i].IsInfinity() {
			return fmt.Errorf("invalid aggregate verification")
		}
		h, err := curve.HashToG1(msg, nil)
		if err != nil {
			return err
		}
		points = append(points, h)
		keys = append(keys, vks[i].G2Affine)
	}
	ok, err := curve.PairingCheck(points, keys)
	if err != nil || !ok {
		return fmt.Errorf("invalid aggregate verification")
	}
	return nil
}
