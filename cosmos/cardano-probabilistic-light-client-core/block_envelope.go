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
	headerRaw, body, err := splitBlock(raw)
	if err != nil {
		return nil, err
	}
	header, err := DecodeLedgerHeader(headerRaw)
	if err != nil {
		return nil, err
	}
	return &BlockEnvelope{header: header, body: body}, nil
}

func splitBlock(raw []byte) ([]byte, rawBlockBodyFields, error) {
	if err := validateBlockCBOR(raw); err != nil {
		return nil, rawBlockBodyFields{}, err
	}
	header, body, err := splitSegmentedBlock(raw)
	if err != nil {
		return nil, rawBlockBodyFields{}, err
	}
	if len(header) > MaxHeaderCBORBytes {
		return nil, rawBlockBodyFields{}, fmt.Errorf("embedded header exceeds %d bytes", MaxHeaderCBORBytes)
	}
	return header, body, nil
}

type segmentedBlockEnvelope struct {
	cbor.StructAsArray
	Header              cbor.RawMessage
	Transactions        cbor.RawMessage
	Witnesses           cbor.RawMessage
	Metadata            cbor.RawMessage
	InvalidTransactions cbor.RawMessage
}

// Babbage and Conway share the same four body components. A fixed
// outer shape avoids allocating one RawMessage per unexpected field.
func splitSegmentedBlock(raw []byte) ([]byte, rawBlockBodyFields, error) {
	var fields segmentedBlockEnvelope
	consumed, err := cbor.Decode(raw, &fields)
	if err != nil {
		return nil, rawBlockBodyFields{}, err
	}
	if consumed != len(raw) {
		return nil, rawBlockBodyFields{}, fmt.Errorf("unexpected trailing block data")
	}
	return fields.Header, rawBlockBodyFields{
		transactionBodies:      fields.Transactions,
		transactionWitnessSets: fields.Witnesses,
		transactionMetadataSet: fields.Metadata,
		invalidTransactions:    fields.InvalidTransactions,
	}, nil
}

func (e *BlockEnvelope) Header() *ledger.BabbageBlockHeader { return e.header }

// VerifyBodyCommitment authenticates raw body bytes only after the caller has
// verified Header against trusted client state. Full decoding may follow only
// when both checks succeed.
func (e *BlockEnvelope) VerifyBodyCommitment() error {
	valid, err := e.body.verifyCommitment(HeaderBodyHash(e.header))
	if err != nil {
		return err
	}
	if !valid {
		return fmt.Errorf("block body does not match the authenticated header commitment")
	}
	return nil
}
