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
	body   blockBody
}

// blockBody keeps the commitment and full decoder for one wire format
// together. Both entry points select the format from the same bounded input.
// No format may decode transactions during header or commitment verification.
type blockBody interface {
	verifyCommitment(expected string) (bool, error)
	decodeBlock(raw []byte) (ledger.Block, error)
	encodeOpening(header *ledger.BabbageBlockHeader) ([]byte, error)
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

func splitBlock(raw []byte) ([]byte, blockBody, error) {
	if err := validateBlockCBOR(raw); err != nil {
		return nil, nil, err
	}
	// Shape selects a candidate parser only. The producer can advertise the
	// same protocol version on either side of a fork. Only the signed body
	// commitment can authenticate the candidate. Never retry a failed digest
	// under another format.
	split := splitSegmentedBlock
	if count, _, indefinite := cbor.ArrayInfo(raw); dijkstraRehearsal && !indefinite && count == 2 {
		split = splitDijkstraBlock
	}
	header, body, err := split(raw)
	if err != nil {
		return nil, nil, err
	}
	if len(header) > MaxHeaderCBORBytes {
		return nil, nil, fmt.Errorf("embedded header exceeds %d bytes", MaxHeaderCBORBytes)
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
func splitSegmentedBlock(raw []byte) ([]byte, blockBody, error) {
	var fields segmentedBlockEnvelope
	consumed, err := cbor.Decode(raw, &fields)
	if err != nil {
		return nil, nil, err
	}
	if consumed != len(raw) {
		return nil, nil, fmt.Errorf("unexpected trailing block data")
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
