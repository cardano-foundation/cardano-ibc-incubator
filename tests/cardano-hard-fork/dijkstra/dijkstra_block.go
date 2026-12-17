package probabilisticcore

import (
	"bytes"
	"encoding/hex"
	"fmt"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"golang.org/x/crypto/blake2b"
)

// Segmented blocks open four components. The Dijkstra rehearsal verifies
// the exact encoded body instead. Both decoders use the same selection.
type blockBody struct {
	rawBlockBodyFields
	dijkstra dijkstraBody
}

func (body blockBody) verifyCommitment(expected string) (bool, error) {
	if body.dijkstra != nil {
		return body.dijkstra.verifyCommitment(expected)
	}
	return body.rawBlockBodyFields.verifyCommitment(expected)
}

func (body blockBody) decodeBlock(raw []byte) (ledger.Block, error) {
	if body.dijkstra != nil {
		return body.dijkstra.decodeBlock(raw)
	}
	return body.rawBlockBodyFields.decodeBlock(raw)
}

// Dijkstra commits to one encoded body. Retain its exact bytes, including
// the array prefix, until after the caller authenticates the Praos header.
type dijkstraBody []byte

func splitDijkstraBlock(raw []byte) ([]byte, dijkstraBody, error) {
	var fields struct {
		cbor.StructAsArray
		Header cbor.RawMessage
		Body   cbor.RawMessage
	}
	if _, err := cbor.DecodeExact(raw, &fields); err != nil {
		return nil, nil, err
	}
	if count, _, indefinite := cbor.ArrayInfo(fields.Body); indefinite || count != 3 {
		return nil, nil, fmt.Errorf("expected three Dijkstra body fields")
	}
	return fields.Header, dijkstraBody(fields.Body), nil
}

func (body dijkstraBody) verifyCommitment(expected string) (bool, error) {
	hash, err := hex.DecodeString(expected)
	if err != nil {
		return false, fmt.Errorf("block body hash decode error: %w", err)
	}
	actual := blake2b.Sum256(body)
	return bytes.Equal(actual[:], hash), nil
}

func (body dijkstraBody) decodeBlock(raw []byte) (ledger.Block, error) {
	// A block transaction carries its own validity flag after the auxiliary
	// data. Check the minimum body size before allocating typed transactions.
	var fields struct {
		cbor.StructAsArray
		Transactions []cbor.RawMessage
		Leios, Peras cbor.RawMessage
	}
	if _, err := cbor.DecodeExact(body, &fields); err != nil {
		return nil, err
	}
	if !bytes.Equal(fields.Leios, []byte{0xf6}) || !bytes.Equal(fields.Peras, []byte{0xf6}) {
		return nil, fmt.Errorf("unsupported Dijkstra block certificate")
	}
	for i, rawTx := range fields.Transactions {
		var tx struct {
			cbor.StructAsArray
			Body, Witnesses, Auxiliary, Valid cbor.RawMessage
		}
		if _, err := cbor.DecodeExact(rawTx, &tx); err != nil {
			return nil, fmt.Errorf("Dijkstra transaction %d: %w", i, err)
		}
		if len(tx.Body) < 7 {
			return nil, fmt.Errorf("Dijkstra transaction %d body is shorter than its required fields", i)
		}
	}
	block, err := ledger.NewDijkstraBlockFromCbor(raw)
	if err != nil {
		return nil, err
	}
	if _, err := nativeBabbageHeader(block); err != nil {
		return nil, err
	}
	if err := validateDijkstraBody(block); err != nil {
		return nil, err
	}
	return block, nil
}

func validateDijkstraBody(block *ledger.DijkstraBlock) error {
	if block.BlockBodySize() != uint64(len(block.BlockBody.Cbor())) {
		return fmt.Errorf("Dijkstra block body size does not match the header")
	}
	if block.BlockBody.LeiosCertificate != nil || block.BlockBody.PerasCertificate != nil {
		return fmt.Errorf("unsupported Dijkstra block certificate")
	}
	// Each sub-transaction has its own output indices, transaction ID and
	// certificate witnesses. A flattened list would attribute them to the
	// outer transaction and could miss a pool change.
	for i := range block.BlockBody.Transactions {
		if len(block.BlockBody.Transactions[i].Body.TxSubTransactions.Items()) != 0 {
			return fmt.Errorf("unsupported Dijkstra sub-transactions")
		}
	}
	return nil
}

// The rehearsal's v2 opening is [2, header, body]. The signed hash covers
// the entire encoded body, so even the array prefixes must survive transport.
type dijkstraOpening struct {
	cbor.StructAsArray
	Version      uint
	Header, Body cbor.RawMessage
}

func (body dijkstraBody) encodeOpening(header *ledger.BabbageBlockHeader) ([]byte, error) {
	opening := OpeningEnvelope{header: header, dijkstra: body}
	if _, err := opening.DecodeBody(); err != nil {
		return nil, err
	}
	wire, err := cbor.Encode(dijkstraOpening{Version: 2, Header: header.Cbor(), Body: cbor.RawMessage(body)})
	if err != nil {
		return nil, err
	}
	if len(wire) > MaxBlockCBORBytes {
		return nil, fmt.Errorf("block opening exceeds %d bytes", MaxBlockCBORBytes)
	}
	return wire, nil
}

func decodeDijkstraOpening(raw []byte) (*OpeningEnvelope, error) {
	var w dijkstraOpening
	if err := rawBlockDecMode.Unmarshal(raw, &w); err != nil {
		return nil, err
	}
	h, err := DecodeLedgerHeader(w.Header)
	if err != nil {
		return nil, err
	}
	if count, _, indefinite := cbor.ArrayInfo(w.Body); indefinite || count != 3 {
		return nil, fmt.Errorf("expected three Dijkstra body fields")
	}
	return &OpeningEnvelope{header: h, dijkstra: dijkstraBody(w.Body)}, nil
}

func (body dijkstraBody) open(header *ledger.BabbageBlockHeader) (*TransactionBlock, error) {
	valid, err := body.verifyCommitment(HeaderBodyHash(header))
	if err != nil {
		return nil, err
	}
	if !valid {
		return nil, fmt.Errorf("block body commitment mismatch")
	}
	if uint64(len(body)) != header.Body.BlockBodySize {
		return nil, fmt.Errorf("Dijkstra block body size does not match the header")
	}
	// Restore only the outer block array for the ledger decoder.
	raw := append([]byte{0x82}, header.Cbor()...)
	raw = append(raw, body...)
	full, err := body.decodeBlock(raw)
	if err != nil {
		return nil, err
	}
	block := &TransactionBlock{header: header, txs: full.Transactions()}
	block.certificates, err = collectPoolCertificates(block)
	if err != nil {
		return nil, err
	}
	return block, nil
}
