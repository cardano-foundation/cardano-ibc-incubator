//go:build cgo && mithril_blst

package crypto

import (
	"fmt"

	blst "github.com/supranational/blst/bindings/go"
)

type BlstSig = blst.P1Affine

type BlstVk = blst.P2Affine

type AggregateSignature = blst.P1Aggregate

func vkFromP2Affine(vk *VerificationKey) *blst.P2 {
	projectiveP2 := &blst.P2{}
	projectiveP2.FromAffine(vk.BlstVk)
	return projectiveP2
}

func sigToP1(sig *BlstSig) *blst.P1 {
	projectiveP1 := blst.P1{}
	projectiveP1.FromAffine(sig)
	return &projectiveP1
}

func p2AffineToVk(groupedVks *blst.P2) *BlstVk {
	p2Affine := groupedVks.ToAffine()
	return p2Affine
}

func p1AffineToSig(groupedSigs *blst.P1) *BlstSig {
	p1Affine := groupedSigs.ToAffine()
	return p1Affine
}

func decodeKey(b []byte) *BlstVk {
	p := new(BlstVk).Uncompress(b)
	if p == nil || !p.KeyValidate() {
		return nil
	}
	return p
}

func decodeSig(b []byte) *BlstSig {
	p := new(BlstSig).Uncompress(b)
	if p == nil || !p.SigValidate(true) {
		return nil
	}
	return p
}

func validSignature(s *Signature, vk *VerificationKey, msg []byte) bool {
	// decodeSig checked the signature subgroup. Verify validates the key here.
	return s.BlstSig.Verify(false, vk.BlstVk, true, msg, nil)
}

func weightedAggregate(vks []*VerificationKey, sigs []*Signature, scalars []byte) (*VerificationKey, *Signature, error) {
	p1s := []*blst.P1{}
	p2s := []*blst.P2{}

	for _, sig := range sigs {
		p1s = append(p1s, sigToP1(sig.BlstSig))
	}

	for _, vk := range vks {
		p2s = append(p2s, vkFromP2Affine(vk))
	}

	groupedSigs := blst.P1sToAffine(p1s)
	groupedVks := blst.P2sToAffine(p2s)

	// Apply each signer's 128-bit weight to both its signature and its key.
	aggrSig := p1AffineToSig(groupedSigs.Mult(scalars, 128))
	aggrVk := p2AffineToVk(groupedVks.Mult(scalars, 128))

	return &VerificationKey{aggrVk}, &Signature{aggrSig}, nil
}

// Batch verify several sets of signatures with their corresponding verification keys.
func (s *Signature) BatchVerifyAggregates(msgs [][]byte, vks []*VerificationKey, sigs []*Signature) error {
	blstSigs := make([]*blst.P1Affine, len(sigs))
	for i, sig := range sigs {
		blstSigs[i] = sig.BlstSig
	}

	aggregateSig := new(AggregateSignature)
	if ok := aggregateSig.Aggregate(blstSigs, false); !ok {
		return fmt.Errorf("invalid aggregate signature")
	}
	batchedSig := aggregateSig.ToAffine()

	p2Vks := make([]*BlstVk, len(vks))
	for i, vk := range vks {
		p2Vks[i] = vk.BlstVk
	}

	// Each message is paired with its own key when checking the summed signature.
	if ok := batchedSig.AggregateVerify(false, p2Vks, true, msgs, nil); !ok {
		return fmt.Errorf("invalid aggregate verification")
	}

	return nil
}
