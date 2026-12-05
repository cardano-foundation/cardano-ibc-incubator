package probabilisticcore

import (
	"fmt"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
)

const (
	MaxBlockCBORBytes  = 96 * 1024
	MaxHeaderCBORBytes = 1100
)

// BlockEnvelope parses only the signed header and raw body fields. It does not
// construct transaction, witness or metadata objects or authenticate the header.
type BlockEnvelope struct {
	header *ledger.BabbageBlockHeader
	body   rawBlockBodyFields
}

func DecodeBlockEnvelope(raw []byte) (envelope *BlockEnvelope, err error) {
	defer recoverDecodePanic(&envelope, &err)
	if len(raw) > MaxBlockCBORBytes {
		return nil, fmt.Errorf("block witness exceeds %d bytes", MaxBlockCBORBytes)
	}
	// A fixed outer shape avoids allocating one RawMessage per element of an
	// attacker-supplied top-level array before discovering it is not a block.
	var fields struct {
		cbor.StructAsArray
		Header              cbor.RawMessage
		Transactions        cbor.RawMessage
		Witnesses           cbor.RawMessage
		Metadata            cbor.RawMessage
		InvalidTransactions cbor.RawMessage
	}
	consumed, err := cbor.Decode(raw, &fields)
	if err != nil {
		return nil, err
	}
	if consumed != len(raw) {
		return nil, fmt.Errorf("unexpected trailing block data")
	}
	if len(fields.Header) > MaxHeaderCBORBytes {
		return nil, fmt.Errorf("embedded header exceeds %d bytes", MaxHeaderCBORBytes)
	}
	header, err := DecodeLedgerHeader(fields.Header)
	if err != nil {
		return nil, err
	}
	return &BlockEnvelope{header: header, body: rawBlockBodyFields{fields.Transactions, fields.Witnesses, fields.Metadata, fields.InvalidTransactions}}, nil
}

func (e *BlockEnvelope) Header() *ledger.BabbageBlockHeader { return e.header }

// VerifyBodyCommitment authenticates raw body bytes only after the caller has
// verified Header against trusted client state. Full decoding may follow only
// when both checks succeed. This covers all four body fields, including the
// invalid-transaction list, without interpreting their contents.
func (e *BlockEnvelope) VerifyBodyCommitment() error {
	valid, err := verifyRawBlockBody(e.body, HeaderBodyHash(e.header))
	if err != nil {
		return err
	}
	if !valid {
		return fmt.Errorf("block body does not match the authenticated header commitment")
	}
	return nil
}
