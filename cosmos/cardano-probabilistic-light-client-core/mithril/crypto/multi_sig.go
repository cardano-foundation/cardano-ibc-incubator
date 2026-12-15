package crypto

import (
	"encoding"
	"encoding/binary"
	"fmt"

	"golang.org/x/crypto/blake2b"
)

// VerificationKey is a Mithril verification key in G2.
type VerificationKey struct {
	*BlstVk
}

type Signature struct {
	*BlstSig
}

// ====================== VerificationKey implementation ======================
// Convert an `VerificationKey` to its compressed byte representation.
func (vk *VerificationKey) ToBytes() []byte {
	return vk.BlstVk.Compress()
}

// Convert a compressed byte string into a `VerificationKey`.
//
// # Error
// This function fails if the bytes do not represent a compressed point of the prime
// order subgroup of the curve Bls12-381.
func (vk *VerificationKey) FromBytes(bytes []byte) (*VerificationKey, error) {
	return vk.FromBytesWithMeter(bytes, nil)
}

func (vk *VerificationKey) FromBytesWithMeter(bytes []byte, meter *Meter) (*VerificationKey, error) {
	meter.Charge(PointDecodeGas)
	if len(bytes) != 96 {
		return nil, fmt.Errorf("verification key must be exactly 96 bytes")
	}

	vk.BlstVk = decodeKey(bytes)
	if vk.BlstVk == nil {
		return nil, fmt.Errorf("verification key: invalid verification key bytes, %v", bytes)
	}

	return vk, nil
}

// ====================== Signature implementation ======================
// Verify a signature against a verification key.
func (s *Signature) Verify(msg []byte, mvk *VerificationKey) error {
	if ok := validSignature(s, mvk, msg); !ok {
		return fmt.Errorf("invalid signature")
	}
	return nil
}

// Dense mapping function indexed by the index to be evaluated.
// We hash the signature to produce a 64 bytes integer.
// The return value of this function refers to
// `ev = H("map" || msg || index || σ) <- MSP.Eval(msg,index,σ)` given in paper.
func (s *Signature) Eval(msg []byte, index Index) ([]byte, error) {
	hasher, err := blake2b.New512(nil)
	if err != nil {
		return nil, err
	}
	hasher.Write([]byte("map"))
	hasher.Write(msg)
	// mithril-stm hashes the index little-endian.
	indexBytes := make([]byte, 8)
	binary.LittleEndian.PutUint64(indexBytes, uint64(index))
	hasher.Write(indexBytes)
	hasher.Write(s.ToBytes())

	var result [64]byte
	copy(result[:], hasher.Sum(nil))
	return result[:], nil
}

// ToBytes returns Mithril's 48-byte compressed G1 signature encoding.
func (s *Signature) ToBytes() []byte {
	var bytes [48]byte
	copy(bytes[:], s.BlstSig.Compress())
	return bytes[:]
}

// Convert a string of bytes into a `MspSig`.
//
// # Error
// Returns an error if the byte string does not represent a point in the curve.
func (s *Signature) FromBytes(data []byte) (*Signature, error) {
	return s.FromBytesWithMeter(data, nil)
}

func (s *Signature) FromBytesWithMeter(data []byte, meter *Meter) (*Signature, error) {
	meter.Charge(PointDecodeGas)
	if len(data) != 48 {
		return nil, fmt.Errorf("data must be exactly 48 bytes")
	}
	// As mithril-stm's sig_validate: a subgroup point other than infinity.
	s.BlstSig = decodeSig(data)
	if s.BlstSig == nil {
		return nil, fmt.Errorf("signature is not a valid compressed G1 subgroup point")
	}
	return s, nil
}

// Aggregate combines signatures and verification keys with the same signer weights.
func (s *Signature) Aggregate(vks []*VerificationKey, sigs []*Signature) (*VerificationKey, *Signature, error) {
	if len(vks) != len(sigs) || len(vks) == 0 {
		return nil, nil, fmt.Errorf("invalid input: number of verification keys and signatures must match and not be empty")
	}

	if len(vks) == 1 {
		return vks[0], sigs[0], nil
	}

	hashedSigs, err := blake2b.New(16, nil)
	if err != nil {
		return nil, nil, err
	}

	// The weight hash starts with all compressed signatures in signer order.
	for _, sig := range sigs {
		hashedSigs.Write(sig.ToBytes())
	}

	// Each signer weight starts with the same ordered signatures.
	prefixState, err := hashedSigs.(encoding.BinaryMarshaler).MarshalBinary()
	if err != nil {
		return nil, nil, err
	}
	state := hashedSigs.(encoding.BinaryUnmarshaler)

	var scalars []byte
	for index := range sigs {
		hasher := hashedSigs
		indexBytes := make([]byte, 8)
		binary.BigEndian.PutUint64(indexBytes, uint64(index))
		hasher.Write(indexBytes)
		scalars = append(scalars, hasher.Sum(nil)...)
		if err := state.UnmarshalBinary(prefixState); err != nil {
			return nil, nil, err
		}
	}

	return weightedAggregate(vks, sigs, scalars)
}

// Verify a set of signatures with their corresponding verification keys using the
// aggregation mechanism of Figure 6.
func (s *Signature) VerifyAggregate(msg []byte, vks []*VerificationKey, sigs []*Signature) error {
	return s.VerifyAggregateWithMeter(msg, vks, sigs, nil)
}

func (s *Signature) VerifyAggregateWithMeter(msg []byte, vks []*VerificationKey, sigs []*Signature, meter *Meter) error {
	meter.Charge(AggregateVerifyGas + uint64(len(vks))*AggregateSignerGas)
	aggrVk, aggrSig, err := s.Aggregate(vks, sigs)
	if err != nil {
		return err
	}

	if ok := validSignature(aggrSig, aggrVk, msg); !ok {
		return fmt.Errorf("verify aggregate: invalid signature")
	}
	return nil
}
