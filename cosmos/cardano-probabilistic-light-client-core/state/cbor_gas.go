package state

import (
	"fmt"
	"github.com/blinklabs-io/gouroboros/ledger"
)

// Local calibration and its limits are recorded in the core README. Charges
// depend only on wire bytes, not runtime, cache state or decoder success.
const (
	CBORScanBaseGas   uint64 = 10_000
	CBORScanByteGas   uint64 = 16
	CBORDecodeBaseGas uint64 = 25_000
	CBORDecodeByteGas uint64 = 96
)

// Leave six million of the verification allowance for packet processing and
// store work. Large bodies can always be submitted one at a time.
const MaxBlockDecodingWorkGas uint64 = MaxVerificationWorkGas - 6_000_000

// Openings retain the full decoder rate on every disclosed byte. Both
// packing and execution must charge the same witness, including its header.
func blockWitnessWorkGas(block *ProbabilisticBlock) uint64 {
	gas := NativeBlockVerificationGas + CBORScanBaseGas + CBORScanByteGas*uint64(len(block.bodyWitness())+len(block.HeaderCbor))
	if len(block.bodyWitness()) > 0 {
		gas += CBORDecodeBaseGas + CBORDecodeByteGas*uint64(len(block.bodyWitness()))
	}
	return gas
}

func blockDecodePackingError() error {
	// Hermes recognizes this existing error during simulation and reduces the
	// chunk before broadcast. Keep the prefix shared with the execution check.
	return fmt.Errorf("bounded verification operation exceeded its metered gas envelope: projected CBOR work exceeds %d gas", MaxBlockDecodingWorkGas)
}

func observationBlockBatchCount(blocks []*ProbabilisticBlock, maximum int) (int, error) {
	var gas uint64
	count := 0
	for _, block := range blocks[:minimumInt(len(blocks), maximum)] {
		if block == nil {
			return 0, fmt.Errorf("nil observation block")
		}
		if err := validateProbabilisticBlockWitness(block, "observation", false); err != nil {
			return 0, err
		}
		next := blockWitnessWorkGas(block)
		if gas+next > MaxBlockDecodingWorkGas {
			break
		}
		gas += next
		count++
	}
	if count == 0 {
		return 0, blockDecodePackingError()
	}
	return count, nil
}

func prepayBlockWitnesses(ctx Context, blocks []*ProbabilisticBlock) {
	if ctx.ConsumeGas == nil {
		return
	}
	for _, block := range blocks {
		// ValidateBasic has already bounded the number and size of these witnesses.
		size := len(block.bodyWitness()) + len(block.HeaderCbor)
		ctx.ConsumeGas(NativeBlockVerificationGas, "Cardano native header verification")
		// Covers transcript and envelope scans, header parsing and raw body hashing.
		ctx.ConsumeGas(CBORScanBaseGas+CBORScanByteGas*uint64(size), "Cardano CBOR envelope and commitment")
	}
}

func chargeBlockDecode(ctx Context, raw []byte) {
	if ctx.ConsumeGas != nil {
		// Keep this outside decoder panic recovery. The host must see its original
		// out-of-gas panic and no decoded allocations may happen before this call.
		ctx.ConsumeGas(CBORDecodeBaseGas+CBORDecodeByteGas*uint64(len(raw)), "Cardano full body decoding")
	}
}

func decodeLedgerBlockMetered(ctx Context, raw []byte) (ledger.Block, error) {
	chargeBlockDecode(ctx, raw)
	return decodeLedgerBlock(raw)
}
