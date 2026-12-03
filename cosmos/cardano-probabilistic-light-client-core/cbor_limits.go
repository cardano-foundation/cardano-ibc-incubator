package probabilisticcore

import (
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
	var transactions, witnesses []cbor.RawMessage
	if _, err := cbor.Decode(fields.Transactions, &transactions); err != nil {
		return err
	}
	for _, tx := range transactions {
		if len(tx) < 7 {
			return fmt.Errorf("transaction body is shorter than its required fields")
		}
	}
	if _, err := cbor.Decode(fields.Witnesses, &witnesses); err != nil {
		return err
	}
	if len(witnesses) > len(transactions) {
		return fmt.Errorf("witness sets outnumber transaction bodies")
	}
	return nil
}
