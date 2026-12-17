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
// transitions. Segmented openings retain witness sets only for pool signatures.
type TransactionBlock struct {
	full         ledger.Block
	header       *ledger.BabbageBlockHeader
	txs          []ledger.Transaction
	certificates []PoolCertificate
}

// FullTransactionBlock presents a complete block to the same state transition
// code as an opening. Packet processing still checks its original commitment.
func FullTransactionBlock(block ledger.Block) *TransactionBlock {
	if block == nil {
		return nil
	}
	return &TransactionBlock{full: block}
}

func (b *TransactionBlock) IssuerPoolID() string {
	if b.full != nil {
		return b.full.IssuerVkey().PoolId()
	}
	return b.header.IssuerVkey().PoolId()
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

// PoolCertificates returns the signature-checked events in ledger order.
func (b *TransactionBlock) PoolCertificates() []PoolCertificate { return b.certificates }

type blockOpening struct {
	cbor.StructAsArray
	Version             uint
	Header              cbor.RawMessage
	Transactions        cbor.RawMessage
	Witnesses           cbor.RawMessage
	AuxiliaryHash       cbor.RawMessage
	InvalidTransactions cbor.RawMessage
}

func (body rawBlockBodyFields) opening(header *ledger.BabbageBlockHeader) blockOpening {
	digest := func(field []byte) cbor.RawMessage {
		hash := blake2b.Sum256(field)
		return append([]byte{0x58, 32}, hash[:]...)
	}
	return blockOpening{
		Version: 1, Header: header.Cbor(),
		Transactions:        body.transactionBodies,
		Witnesses:           digest(body.transactionWitnessSets),
		AuxiliaryHash:       digest(body.transactionMetadataSet),
		InvalidTransactions: body.invalidTransactions,
	}
}

// OpeningEnvelope retains the exact bytes covered by the signed header.
// The caller authenticates Header before paying for transaction decoding.
type OpeningEnvelope struct {
	header *ledger.BabbageBlockHeader
	body   openingBody
}

type openingBody interface {
	open(*ledger.BabbageBlockHeader) (*TransactionBlock, error)
}

func (e *OpeningEnvelope) Header() *ledger.BabbageBlockHeader { return e.header }

func DecodeOpeningEnvelope(raw []byte) (result *OpeningEnvelope, err error) {
	defer recoverDecodePanic(&result, &err)
	if err := validateBlockCBOR(raw); err != nil {
		return nil, err
	}
	if dijkstraRehearsal && len(raw) >= 2 && raw[0] == 0x83 && raw[1] == 2 {
		return decodeDijkstraOpening(raw)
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
	digest := func(d []byte) bool { return len(d) == 34 && d[0] == 0x58 && d[1] == 32 }
	if !digest(w.AuxiliaryHash) || (!digest(w.Witnesses) && !w.disclosesWitnesses()) {
		return nil, errors.New("expected a 32-byte digest or original witness sets")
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
	return &OpeningEnvelope{header: h, body: w}, nil
}

// A digest is a byte string. The disclosed component keeps its exact array
// or legacy map encoding, including all the witnesses unrelated to pools.
func (w blockOpening) disclosesWitnesses() bool {
	return len(w.Witnesses) > 0 && (w.Witnesses[0]>>5 == 4 || w.Witnesses[0]>>5 == 5)
}

var errPoolWitnessesRequired = errors.New("pool certificate requires the complete witness sets")

// DecodeBody authenticates the opening against its header before decoding
// transactions and checking pool signatures.
func (e *OpeningEnvelope) DecodeBody() (result *TransactionBlock, err error) {
	defer recoverDecodePanic(&result, &err)
	return e.body.open(e.header)
}

func (w blockOpening) open(header *ledger.BabbageBlockHeader) (*TransactionBlock, error) {
	var witnessHash []byte
	if w.disclosesWitnesses() {
		digest := blake2b.Sum256(w.Witnesses)
		witnessHash = digest[:]
	} else {
		witnessHash = w.Witnesses[2:]
	}
	digest := bodyCommitment(w.Transactions, witnessHash, w.AuxiliaryHash[2:], w.InvalidTransactions)
	if !bytes.Equal(digest[:], header.Body.BlockBodyHash.Bytes()) {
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
		var witnesses []ledger.ConwayTransactionWitnessSet
		if w.disclosesWitnesses() {
			witnesses, err = decodeConwayWitnessSets(w.Witnesses, count)
			if err != nil {
				return nil, err
			}
		}
		for i := range bodies {
			tx := &ledger.ConwayTransaction{Body: bodies[i], TxIsValid: !skip[i]}
			if witnesses != nil {
				tx.WitnessSet = witnesses[i]
			}
			txs[i] = tx
		}
	} else {
		bodies, err := decodeBabbageTransactionBodies(w.Transactions)
		if err != nil {
			return nil, err
		}
		var witnesses []ledger.BabbageTransactionWitnessSet
		if w.disclosesWitnesses() {
			witnesses, err = decodeBabbageWitnessSets(w.Witnesses, count)
			if err != nil {
				return nil, err
			}
		}
		for i := range bodies {
			tx := &ledger.BabbageTransaction{Body: bodies[i], TxIsValid: !skip[i]}
			if witnesses != nil {
				tx.WitnessSet = witnesses[i]
			}
			txs[i] = tx
		}
		txs = attachLegacyDatums(txs, extractLegacyInlineDatums(w.Transactions), extractLegacyCollateralDatums(w.Transactions))
	}
	block := &TransactionBlock{header: header, txs: txs}
	block.certificates, err = collectPoolCertificates(block)
	if err != nil {
		return nil, err
	}
	if w.disclosesWitnesses() && len(block.certificates) == 0 {
		return nil, errors.New("witness sets must be hashed when no pool signatures are required")
	}
	return block, nil
}

// DecodeBlockOpening is used for off-chain planning and authenticated
// continuations. Live observations verify the signed header before DecodeBody.
func DecodeBlockOpening(raw []byte) (*TransactionBlock, error) {
	env, err := DecodeOpeningEnvelope(raw)
	if err != nil {
		return nil, err
	}
	return env.DecodeBody()
}

// EncodeBlockOpening builds the body witness for the ledger commitment.
func EncodeBlockOpening(raw []byte) ([]byte, error) {
	envelope, err := DecodeBlockEnvelope(raw)
	if err != nil {
		return nil, err
	}
	wire, err := envelope.body.encodeOpening(envelope.header)
	if err != nil {
		return nil, err
	}
	if len(wire) > MaxBlockCBORBytes {
		return nil, fmt.Errorf("block opening exceeds %d bytes", MaxBlockCBORBytes)
	}
	return wire, nil
}

func (body rawBlockBodyFields) encodeOpening(header *ledger.BabbageBlockHeader) ([]byte, error) {
	w := body.opening(header)
	opening := OpeningEnvelope{header: header, body: w}
	if _, err := opening.DecodeBody(); errors.Is(err, errPoolWitnessesRequired) {
		w.Witnesses = body.transactionWitnessSets
	} else if err != nil {
		return nil, err
	}
	return cbor.Encode(w)
}
