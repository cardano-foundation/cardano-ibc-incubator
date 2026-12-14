package probabilisticcore

import (
	"bytes"
	"errors"
	"fmt"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/ledger/common"
	"golang.org/x/crypto/blake2b"
)

// TransactionBlock is the part of a block used for packet and HostState
// transitions. Only a complete ledger.Block can supply pool signatures.
type TransactionBlock struct {
	full   ledger.Block
	header *ledger.BabbageBlockHeader
	txs    []ledger.Transaction
}

// FullTransactionBlock presents a complete block to the same state transition
// code as an opening. Packet processing still checks its original commitment.
func FullTransactionBlock(block ledger.Block) *TransactionBlock {
	if block == nil {
		return nil
	}
	return &TransactionBlock{full: block}
}

func (b *TransactionBlock) BlockNumber() uint64 {
	if b.full != nil {
		return b.full.BlockNumber()
	}
	return b.header.BlockNumber()
}

func (b *TransactionBlock) Hash() common.Blake2b256 {
	if b.full != nil {
		return b.full.Hash()
	}
	return b.header.Hash()
}

func (b *TransactionBlock) Transactions() []ledger.Transaction {
	if b.full != nil {
		return b.full.Transactions()
	}
	return b.txs
}

type blockOpening struct {
	cbor.StructAsArray
	Version             uint
	Header              cbor.RawMessage
	Transactions        cbor.RawMessage
	WitnessHash         cbor.RawMessage
	AuxiliaryHash       cbor.RawMessage
	InvalidTransactions cbor.RawMessage
}

func makeBlockOpening(e *BlockEnvelope) blockOpening {
	digest := func(field []byte) cbor.RawMessage {
		hash := blake2b.Sum256(field)
		return append([]byte{0x58, 32}, hash[:]...)
	}
	return blockOpening{
		Version: 1, Header: e.header.Cbor(),
		Transactions:        e.body.transactionBodies,
		WitnessHash:         digest(e.body.transactionWitnessSets),
		AuxiliaryHash:       digest(e.body.transactionMetadataSet),
		InvalidTransactions: e.body.invalidTransactions,
	}
}

// OpeningEnvelope retains the exact bytes covered by the signed header.
// The caller authenticates Header before paying for transaction decoding.
type OpeningEnvelope struct {
	header *ledger.BabbageBlockHeader
	fields blockOpening
}

func (e *OpeningEnvelope) Header() *ledger.BabbageBlockHeader { return e.header }

func DecodeOpeningEnvelope(raw []byte) (result *OpeningEnvelope, err error) {
	defer recoverDecodePanic(&result, &err)
	if err := validateBlockCBOR(raw); err != nil {
		return nil, err
	}
	if len(raw) < 2 || raw[0] != 0x86 || raw[1] != 1 {
		return nil, errors.New("unsupported block opening version or shape")
	}
	var w blockOpening
	if err := rawBlockDecMode.Unmarshal(raw, &w); err != nil {
		return nil, err
	}
	if len(w.Header) > MaxHeaderCBORBytes {
		return nil, fmt.Errorf("embedded header exceeds %d bytes", MaxHeaderCBORBytes)
	}
	for _, d := range []cbor.RawMessage{w.WitnessHash, w.AuxiliaryHash} {
		if len(d) != 34 || d[0] != 0x58 || d[1] != 32 {
			return nil, errors.New("expected a 32-byte digest")
		}
	}
	for _, a := range []cbor.RawMessage{w.Transactions, w.InvalidTransactions} {
		if len(a) == 0 || a[0]>>5 != 4 {
			return nil, errors.New("opening bodies and invalid indices must be arrays")
		}
	}
	h, err := DecodeLedgerHeader(w.Header)
	if err != nil {
		return nil, err
	}
	return &OpeningEnvelope{h, w}, nil
}

var errPoolWitnessesRequired = errors.New("pool certificate requires the complete witness sets")

// DecodeBody binds both disclosed components and both digests to the header.
// Determine eligibility from all committed bodies, including the invalid mask.
func (e *OpeningEnvelope) DecodeBody() (result *TransactionBlock, err error) {
	defer recoverDecodePanic(&result, &err)
	w := e.fields
	digest := bodyCommitment(w.Transactions, w.WitnessHash[2:], w.AuxiliaryHash[2:], w.InvalidTransactions)
	if !bytes.Equal(digest[:], e.header.Body.BlockBodyHash.Bytes()) {
		return nil, errors.New("block body commitment mismatch")
	}
	count, err := validateTransactionBodies(w.Transactions)
	if err != nil {
		return nil, err
	}
	invalid, err := decodeInvalidTransactions(w.InvalidTransactions, count)
	if err != nil {
		return nil, err
	}
	skip := make([]bool, count)
	for _, index := range invalid {
		skip[index] = true
	}
	txs := make([]ledger.Transaction, count)
	if bodies, err := decodeConwayTransactionBodies(w.Transactions); err == nil {
		for i := range bodies {
			txs[i] = &ledger.ConwayTransaction{Body: bodies[i], TxIsValid: !skip[i]}
		}
	} else {
		bodies, err := decodeBabbageTransactionBodies(w.Transactions)
		if err != nil {
			return nil, err
		}
		for i := range bodies {
			txs[i] = &ledger.BabbageTransaction{Body: bodies[i], TxIsValid: !skip[i]}
		}
		txs = attachLegacyDatums(txs, extractLegacyInlineDatums(w.Transactions), extractLegacyCollateralDatums(w.Transactions))
	}
	for i, tx := range txs {
		if skip[i] {
			continue
		}
		for _, cert := range tx.Certificates() {
			switch cert.(type) {
			case *ledger.PoolRegistrationCertificate, *ledger.PoolRetirementCertificate:
				return nil, errPoolWitnessesRequired
			}
		}
	}
	return &TransactionBlock{header: e.header, txs: txs}, nil
}

// SelectBlockOpening is the Go producer used by native observation builders.
// A nil witness means the caller must keep the original block.
func SelectBlockOpening(raw []byte) ([]byte, error) {
	envelope, err := DecodeBlockEnvelope(raw)
	if err != nil {
		return nil, err
	}
	wire, err := cbor.Encode(makeBlockOpening(envelope))
	if err != nil {
		return nil, err
	}
	if len(wire) >= len(raw) {
		return nil, nil
	}
	opening, err := DecodeOpeningEnvelope(wire)
	if err != nil {
		return nil, err
	}
	if _, err = opening.DecodeBody(); errors.Is(err, errPoolWitnessesRequired) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return wire, nil
}
