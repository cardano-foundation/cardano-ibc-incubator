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

// Segmented blocks open four components. The Dijkstra rehearsal verifies
// the exact encoded body instead. Both decoders use the same selection.
type blockBody struct {
	rawBlockBodyFields
	dijkstra dijkstraBody
}

func (body blockBody) verifyCommitment(expected string) (bool, error) {
	if dijkstraRehearsal && body.dijkstra != nil {
		return body.dijkstra.verifyCommitment(expected)
	}
	return body.rawBlockBodyFields.verifyCommitment(expected)
}

func (body blockBody) decodeBlock(raw []byte) (ledger.Block, error) {
	if dijkstraRehearsal && body.dijkstra != nil {
		return body.dijkstra.decodeBlock(raw)
	}
	return body.rawBlockBodyFields.decodeBlock(raw)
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
		return nil, blockBody{}, err
	}
	// The producer can advertise the same version across a fork. Shape
	// selects a candidate. Only the signed commitment authenticates it.
	var header []byte
	var body blockBody
	var err error
	if count, _, indefinite := cbor.ArrayInfo(raw); dijkstraRehearsal && !indefinite && count == 2 {
		header, body.dijkstra, err = splitDijkstraBlock(raw)
	} else {
		header, body.rawBlockBodyFields, err = splitSegmentedBlock(raw)
	}
	if err != nil {
		return nil, blockBody{}, err
	}
	if len(header) > MaxHeaderCBORBytes {
		return nil, blockBody{}, fmt.Errorf("embedded header exceeds %d bytes", MaxHeaderCBORBytes)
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
