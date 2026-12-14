package probabilisticcore

import (
	"bytes"
	"fmt"

	"github.com/blinklabs-io/gouroboros/cbor"
	fxcbor "github.com/fxamacker/cbor/v2"
)

// Keep the existing ledger nesting bound. A shallow protocol-envelope limit
// would also reject deeply nested metadata in otherwise supported blocks.
const MaxLedgerCBORNesting = 16384

var blockCBORLimits = func() fxcbor.DecMode {
	mode, err := (fxcbor.DecOptions{
		MaxNestedLevels:  MaxLedgerCBORNesting,
		MaxArrayElements: MaxBlockCBORBytes,
		MaxMapPairs:      MaxBlockCBORBytes / 2,
	}).DecMode()
	if err != nil {
		panic(err)
	}
	return mode
}()

// This checks structure without constructing the decoded object graph. Each
// array element takes at least one wire byte and each map pair at least two.
// These count bounds therefore reject impossible declared lengths without
// narrowing the existing 96 KiB witness format. Byte strings remain opaque.
func validateBlockCBOR(raw []byte) error {
	if len(raw) > MaxBlockCBORBytes {
		return fmt.Errorf("block witness exceeds %d bytes", MaxBlockCBORBytes)
	}
	return blockCBORLimits.Wellformed(raw)
}

// A transaction body must contain inputs, outputs and a fee. Even empty
// collections and a zero fee require seven CBOR bytes (a3 00 80 01 80 02 00).
// Witness sets cannot outnumber transactions. Check these wire-format lower
// bounds before the typed decoder allocates a large struct for each entry.
func validateBlockDecodeShape(raw []byte) error {
	if err := validateBlockCBOR(raw); err != nil {
		return err
	}
	var fields rawBlockEnvelope
	if _, err := cbor.Decode(raw, &fields); err != nil {
		return err
	}
	if len(fields.Header) > MaxHeaderCBORBytes {
		return fmt.Errorf("embedded header exceeds %d bytes", MaxHeaderCBORBytes)
	}
	count, err := validateTransactionBodies(fields.Transactions)
	if err != nil {
		return err
	}
	return validateWitnessSetCount(fields.Witnesses, count)
}

func validateTransactionBodies(raw []byte) (int, error) {
	var transactions []cbor.RawMessage
	if _, err := cbor.Decode(raw, &transactions); err != nil {
		return 0, err
	}
	for _, tx := range transactions {
		if len(tx) < 7 {
			return 0, fmt.Errorf("transaction body is shorter than its required fields")
		}
	}
	return len(transactions), nil
}

// The raw era decoders also accept a sparse map keyed by transaction index.
// The enclosing block has already been checked for well-formed CBOR.
func validateWitnessSetCount(raw []byte, txCount int) error {
	count, headerSize, indefinite := cbor.MapInfo(raw)
	if count < 0 {
		var witnesses []cbor.RawMessage
		if _, err := cbor.Decode(raw, &witnesses); err != nil {
			return err
		}
		if len(witnesses) > txCount {
			return fmt.Errorf("witness sets outnumber transaction bodies")
		}
		return nil
	}
	if count > txCount {
		return fmt.Errorf("witness sets outnumber transaction bodies")
	}

	pairs := raw[headerSize:]
	if indefinite {
		pairs = pairs[:len(pairs)-1] // Exclude the terminating break.
	}
	decoder := blockCBORLimits.NewDecoder(bytes.NewReader(pairs))
	for i := 0; decoder.NumBytesRead() < len(pairs); i++ {
		if i >= txCount {
			return fmt.Errorf("witness sets outnumber transaction bodies")
		}
		if pairs[decoder.NumBytesRead()]&cbor.CborTypeMask != 0 {
			return fmt.Errorf("witness map index must be an unsigned integer")
		}
		var index uint64
		if err := decoder.Decode(&index); err != nil {
			return err
		}
		if index >= uint64(txCount) {
			return fmt.Errorf("witness map index %d out of range for tx count %d", index, txCount)
		}
		if err := decoder.Skip(); err != nil {
			return err
		}
	}
	return nil
}
