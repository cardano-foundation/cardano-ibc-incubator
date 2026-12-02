package crypto

import (
	"fmt"
)

// Stake represents the quantity of stake held by a party, represented as a uint64.
type Stake uint64

// Index represents the quorum index for signatures.
// An aggregate signature (StmMultiSig) must have at least k unique indices.
type Index uint64

// Wrapper of the MultiSignature Verification key
type StmVerificationKey = VerificationKey

// Protocol parameters authenticated by the certificate verifier.
type StmParameters struct {
	// Security parameter, upper bound on indices.
	M uint64
	// Quorum parameter.
	K uint64
	// `f` in phi(w) = 1 - (1 - f)^w, where w is the stake of a participant..
	PhiF float64
}

// Signature created by a single party who has won the lottery.
type StmSig struct {
	Sigma       *Signature `json:"sigma,omitempty"`
	Indexes     []Index    `json:"indexes,omitempty"`
	SignerIndex Index      `json:"signer_index,omitempty"`
}

// Stm aggregate key (batch compatible), which contains the merkle tree commitment and the total stake of the system.
// Batch Compat Merkle tree commitment includes the number of leaves in the tree in order to obtain batch path.
type StmAggrVerificationKey struct {
	MTCommitment *MerkleTreeCommitmentBatchCompat `json:"mt_commitment,omitempty"`
	TotalStake   Stake                            `json:"total_stake,omitempty"`
}

// Signature with its registered party.
type StmSigRegParty struct {
	// Stm signature
	Sig *StmSig `json:"sig,omitempty"`
	// Registered party
	RegParty *RegParty `json:"reg_party,omitempty"`
}

type StmAggrSig struct {
	Signatures []StmSigRegParty `json:"signatures,omitempty"`
	BatchProof *BatchPath       `json:"batch_proof,omitempty"`
}

// Verify that all indices of a signature are valid.
func (sig *StmSig) CheckIndices(params *StmParameters, stake Stake, msg []byte, totalStake Stake) error {
	return sig.CheckIndicesWithMeter(params, stake, msg, totalStake, nil)
}

func (sig *StmSig) CheckIndicesWithMeter(params *StmParameters, stake Stake, msg []byte, totalStake Stake, meter *Meter) error {
	for _, index := range sig.Indexes {
		meter.Charge(IndexVisitGas)
		if uint64(index) > params.M {
			return fmt.Errorf("index out of bound")
		}
		ev, err := sig.Sigma.Eval(msg, index)
		if err != nil {
			return err
		}
		if !EvLtPhiWithMeter(params.PhiF, ev, stake, totalStake, meter) {
			return fmt.Errorf("lottery check failed for index %d", index)
		}
	}
	return nil
}

// PreliminaryVerify checks stake, index bounds, uniqueness, quorum and Merkle
// membership without evaluating lottery wins. The returned keys and signatures
// still require aggregate BLS verification before any lottery work.
func (sa *StmAggrSig) PreliminaryVerify(msg []byte, avk *StmAggrVerificationKey, parameters *StmParameters) ([]*Signature, []*VerificationKey, error) {
	return sa.PreliminaryVerifyWithMeter(msg, avk, parameters, nil)
}

func (sa *StmAggrSig) PreliminaryVerifyWithMeter(msg []byte, avk *StmAggrVerificationKey, parameters *StmParameters, meter *Meter) ([]*Signature, []*VerificationKey, error) {
	msgp := avk.MTCommitment.ConcatWithMsg(msg)
	if err := new(CoreVerifier).PreliminaryVerifyWithMeter(avk.TotalStake, sa.Signatures, parameters, msgp, meter); err != nil {
		return nil, nil, err
	}

	var leaves []RegParty
	for _, sigReg := range sa.Signatures {
		leaves = append(leaves, *sigReg.RegParty)
	}

	if err := avk.MTCommitment.CheckWithMeter(leaves, sa.BatchProof, meter); err != nil {
		return nil, nil, err
	}

	return new(CoreVerifier).CollectSigsVks(sa.Signatures)
}

// Verify aggregate signature, by checking that
// * each signature contains only valid indices,
// * the merkle tree path is valid,
// * the aggregate signature validates with respect to the aggregate verification key,
// * each claimed index wins its lottery, after authentication
// (aggregation is computed using functions `MSP.BKey` and `MSP.BSig` as described in Section 2.4 of the paper).
func (sa *StmAggrSig) Verify(msg []byte, avk *StmAggrVerificationKey, parameters *StmParameters) error {
	return sa.VerifyWithMeter(msg, avk, parameters, nil)
}

func (sa *StmAggrSig) VerifyWithMeter(msg []byte, avk *StmAggrVerificationKey, parameters *StmParameters, meter *Meter) error {
	msgp := avk.MTCommitment.ConcatWithMsg(msg)
	sigs, vks, err := sa.PreliminaryVerifyWithMeter(msg, avk, parameters, meter)
	if err != nil {
		return err
	}

	if err := new(Signature).VerifyAggregateWithMeter(msgp, vks, sigs, meter); err != nil {
		return err
	}
	// Lottery arithmetic only runs for authenticated signer leaves and signatures.
	for _, sigReg := range sa.Signatures {
		if err := sigReg.Sig.CheckIndicesWithMeter(parameters, sigReg.RegParty.Stake, msgp, avk.TotalStake, meter); err != nil {
			return err
		}
	}
	return nil
}

// PreliminaryVerify checks stake, index bounds, uniqueness and quorum without
// evaluating lottery wins. The message argument is unused at this stage.
func (cv *CoreVerifier) PreliminaryVerify(totalStake Stake, signatures []StmSigRegParty, parameters *StmParameters, _ []byte) error {
	return cv.PreliminaryVerifyWithMeter(totalStake, signatures, parameters, nil, nil)
}

func (cv *CoreVerifier) PreliminaryVerifyWithMeter(totalStake Stake, signatures []StmSigRegParty, parameters *StmParameters, _ []byte, meter *Meter) error {
	if totalStake == 0 {
		return fmt.Errorf("total stake must be positive")
	}
	// Bounds and uniqueness are checked before any lottery evaluation, which
	// is costly. Otherwise each copy of a repeated winning index would cost an
	// evaluation, and a certificate could repeat one index hundreds of
	// thousands of times. This way at most M+1 indices reach the lottery. The
	// index bounds follow mithril-stm's.
	uniqueIndices := make(map[Index]struct{})
	for _, sigReg := range signatures {
		if sigReg.RegParty.Stake == 0 || sigReg.RegParty.Stake > totalStake {
			return fmt.Errorf("signer stake must be positive and no greater than total stake")
		}
		for _, index := range sigReg.Sig.Indexes {
			meter.Charge(IndexVisitGas)
			if uint64(index) > parameters.M {
				return fmt.Errorf("index out of bound")
			}
			if _, repeated := uniqueIndices[index]; repeated {
				return fmt.Errorf("indices are not unique")
			}
			uniqueIndices[index] = struct{}{}
		}
	}
	if uint64(len(uniqueIndices)) < parameters.K {
		return fmt.Errorf("no quorum: %d < %d", len(uniqueIndices), parameters.K)
	}

	return nil
}

// Collect and return `Vec<Signature>, Vec<VerificationKey>` which will be used
// by the aggregate verification.
func (cv *CoreVerifier) CollectSigsVks(sigRegList []StmSigRegParty) ([]*Signature, []*VerificationKey, error) {
	sigs := make([]*Signature, len(sigRegList))
	vks := make([]*VerificationKey, len(sigRegList))

	for i, sigReg := range sigRegList {
		sigs[i] = sigReg.Sig.Sigma
		vks[i] = sigReg.RegParty.VerificationKey
	}

	return sigs, vks, nil
}

// CoreVerifier checks quorum and collects the keys and signatures for BLS verification.
type CoreVerifier struct{}
