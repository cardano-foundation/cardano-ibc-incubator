package probabilisticcore

import (
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/ledger/common"
	"github.com/blinklabs-io/gouroboros/vrf"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/deterministic"
	fxcbor "github.com/fxamacker/cbor/v2"
	"golang.org/x/crypto/blake2b"
)

const maxSupportedKesEvolutions = uint64(1 << 6)

// Raw fields can contain valid Plutus data deeper than the CBOR default.
// Keep the same finite nesting bound as the ledger decoder.
var rawBlockDecMode = func() fxcbor.DecMode {
	mode, err := (fxcbor.DecOptions{MaxNestedLevels: cbor.MaxNestedLevels}).DecMode()
	if err != nil {
		panic(err)
	}
	return mode
}()

// ErrDecodePanicked marks a panic while decoding relayer-supplied Cardano
// CBOR. gouroboros decoders panicked on malformed blocks before v0.205.4
// (#687), so the entry points that decode such bytes return this error
// instead of letting a panic escape client verification.
var ErrDecodePanicked = errors.New("Cardano CBOR decoder panicked")

// recoverDecodePanic must be deferred directly by a function with named
// results. It turns a panic into ErrDecodePanicked and clears the value.
func recoverDecodePanic[T any](value *T, err *error) {
	if recovered := recover(); recovered != nil {
		var zero T
		*value = zero
		*err = fmt.Errorf("%w: %v", ErrDecodePanicked, recovered)
	}
}

type NativeBlockVerificationResult struct {
	VerifiedVrfOutput                    []byte
	VrfKey                               []byte
	OperationalCertificateSequenceNumber uint64
}

type PraosLeaderEligibilityParameters struct {
	StakeNumerator        uint64
	StakeDenominator      uint64
	ActiveSlotNumerator   uint64
	ActiveSlotDenominator uint64
}

type rawBlockBodyFields struct {
	transactionBodies      []byte
	transactionWitnessSets []byte
	transactionMetadataSet []byte
	invalidTransactions    []byte
}

type rawBodyBlock interface {
	rawBlockBodyFields() rawBlockBodyFields
}

type rawBabbageBlock struct {
	*ledger.BabbageBlock
	bodyFields             rawBlockBodyFields
	legacyDatums           [][]*common.Datum
	legacyCollateralDatums []*common.Datum
	primaryDecodeErr       error
}

func (b *rawBabbageBlock) rawBlockBodyFields() rawBlockBodyFields {
	return b.bodyFields
}

func (b *rawBabbageBlock) Transactions() []ledger.Transaction {
	return attachLegacyDatums(b.BabbageBlock.Transactions(), b.legacyDatums, b.legacyCollateralDatums)
}

type rawConwayBlock struct {
	*ledger.ConwayBlock
	bodyFields       rawBlockBodyFields
	legacyDatums     [][]*common.Datum
	primaryDecodeErr error
}

func (b *rawConwayBlock) rawBlockBodyFields() rawBlockBodyFields {
	return b.bodyFields
}

func (b *rawConwayBlock) Transactions() []ledger.Transaction {
	return attachLegacyDatums(b.ConwayBlock.Transactions(), b.legacyDatums, nil)
}

type legacyDatumTransaction struct {
	ledger.Transaction
	datums          []*common.Datum
	collateralDatum *common.Datum
}

func (t legacyDatumTransaction) Produced() []common.Utxo {
	utxos := t.Transaction.Produced()
	if !t.Transaction.IsValid() && len(utxos) == 1 && t.collateralDatum != nil {
		utxos[0].Output = legacyDatumOutput{TransactionOutput: utxos[0].Output, datum: t.collateralDatum}
		return utxos
	}
	for idx := range utxos {
		if idx < len(t.datums) && t.datums[idx] != nil {
			utxos[idx].Output = legacyDatumOutput{TransactionOutput: utxos[idx].Output, datum: t.datums[idx]}
		}
	}
	return utxos
}

type legacyDatumOutput struct {
	common.TransactionOutput
	datum *common.Datum
}

func (o legacyDatumOutput) Datum() *common.Datum { return o.datum }

func attachLegacyDatums(transactions []ledger.Transaction, datums [][]*common.Datum, collateralDatums []*common.Datum) []ledger.Transaction {
	for idx := range transactions {
		if (idx < len(datums) && len(datums[idx]) > 0) || (idx < len(collateralDatums) && collateralDatums[idx] != nil) {
			var transactionDatums []*common.Datum
			if idx < len(datums) {
				transactionDatums = datums[idx]
			}
			var collateralDatum *common.Datum
			if idx < len(collateralDatums) {
				collateralDatum = collateralDatums[idx]
			}
			transactions[idx] = legacyDatumTransaction{Transaction: transactions[idx], datums: transactionDatums, collateralDatum: collateralDatum}
		}
	}
	return transactions
}

func DecodeLedgerBlock(blockCbor []byte) (block ledger.Block, err error) {
	defer recoverDecodePanic(&block, &err)
	_, body, err := splitBlock(blockCbor)
	if err != nil {
		return nil, err
	}
	return body.decodeBlock(blockCbor)
}

func (bodyFields rawBlockBodyFields) decodeBlock(blockCbor []byte) (ledger.Block, error) {
	if err := bodyFields.validateShape(); err != nil {
		return nil, err
	}
	decodedBlock, err := decodePrimaryBlock(blockCbor)
	if err == nil {
		if wrappedBlock := wrapRawBodyFields(decodedBlock, bodyFields); wrappedBlock != nil {
			return wrappedBlock, nil
		}
		return decodedBlock, nil
	}

	decodedBlock, fallbackErr := decodeRawBodyBlock(blockCbor)
	if fallbackErr == nil {
		switch block := decodedBlock.(type) {
		case *rawBabbageBlock:
			block.primaryDecodeErr = err
		case *rawConwayBlock:
			block.primaryDecodeErr = err
		}
		return decodedBlock, nil
	}

	return nil, fmt.Errorf("%w; raw block fallback failed: %v", err, fallbackErr)
}

// BlockDecodeFallbackCause returns the gouroboros error recovered by the raw
// decoder. It is nil when ordinary decoding succeeded. It does not indicate
// whether the block has passed cryptographic verification.
func BlockDecodeFallbackCause(block ledger.Block) error {
	switch block := block.(type) {
	case *rawBabbageBlock:
		return block.primaryDecodeErr
	case *rawConwayBlock:
		return block.primaryDecodeErr
	default:
		return nil
	}
}

// decodePrimaryBlock accepts the two supported block layouts, just as the raw
// fallback does. An unwrapped header does not identify Babbage versus Conway:
// its protocol version describes the producer's capabilities, not the era.
// Try the typed decoders rather than treating this ambiguity as a decoder failure.
func decodePrimaryBlock(blockCbor []byte) (ledger.Block, error) {
	block, conwayErr := ledger.NewBlockFromCbor(ledger.BlockTypeConway, blockCbor)
	if conwayErr == nil {
		return block, nil
	}
	block, babbageErr := ledger.NewBlockFromCbor(ledger.BlockTypeBabbage, blockCbor)
	if babbageErr == nil {
		return block, nil
	}
	return nil, fmt.Errorf("Conway decoding: %v, Babbage decoding: %w", conwayErr, babbageErr)
}

// DecodeLedgerHeader decodes the signed Praos layout shared by Babbage,
// Conway and Dijkstra. Extended Leios headers are outside this layout.
func DecodeLedgerHeader(headerCbor []byte) (decoded *ledger.BabbageBlockHeader, err error) {
	defer recoverDecodePanic(&decoded, &err)
	if len(headerCbor) > MaxHeaderCBORBytes {
		return nil, fmt.Errorf("header witness exceeds %d bytes", MaxHeaderCBORBytes)
	}
	var header ledger.BabbageBlockHeader
	decodedBytes, err := cbor.Decode(headerCbor, &header)
	if err != nil {
		return nil, fmt.Errorf("Cardano block header decode error: %w", err)
	}
	if decodedBytes != len(headerCbor) {
		return nil, fmt.Errorf(
			"Cardano block header contains trailing bytes: decoded %d of %d",
			decodedBytes,
			len(headerCbor),
		)
	}
	return &header, nil
}

func HeaderPrevHash(header *ledger.BabbageBlockHeader) string {
	return header.Body.PrevHash.String()
}

func HeaderBodyHash(header *ledger.BabbageBlockHeader) string {
	return header.Body.BlockBodyHash.String()
}

func BlockBodyHash(decodedBlock ledger.Block) (string, error) {
	header, err := nativeBabbageHeader(decodedBlock)
	if err != nil {
		return "", err
	}
	return HeaderBodyHash(header), nil
}

func wrapRawBodyFields(decodedBlock ledger.Block, bodyFields rawBlockBodyFields) ledger.Block {
	switch block := decodedBlock.(type) {
	case *ledger.BabbageBlock:
		return &rawBabbageBlock{
			BabbageBlock: block,
			bodyFields:   bodyFields,
		}
	case *ledger.ConwayBlock:
		return &rawConwayBlock{
			ConwayBlock: block,
			bodyFields:  bodyFields,
		}
	default:
		return nil
	}
}

func BlockPrevHash(decodedBlock ledger.Block) (string, error) {
	header, err := nativeBabbageHeader(decodedBlock)
	if err != nil {
		return "", err
	}
	return HeaderPrevHash(header), nil
}

// BuildBlockVerificationArtifacts prepares the legacy Babbage and Conway
// transaction list for ledger.VerifyBlockBody. Use VerifyNativeBlock for
// verification across formats or block.Header().Cbor() for the signed header.
func BuildBlockVerificationArtifacts(decodedBlock ledger.Block) (string, string, []byte, error) {
	switch block := decodedBlock.(type) {
	case *ledger.BabbageBlock:
		bodyHex, err := EncodeNativeVerifiedBlockBodyHex(
			len(block.TransactionBodies),
			func(idx int) []byte {
				return block.TransactionBodies[idx].Cbor()
			},
			func(idx int) []byte {
				return block.TransactionWitnessSets[idx].Cbor()
			},
			transactionMetadataValues(block.TransactionMetadataSet, len(block.TransactionBodies)),
		)
		if err != nil {
			return "", "", nil, err
		}
		return hex.EncodeToString(block.BlockHeader.Cbor()), bodyHex, append([]byte(nil), block.BlockHeader.Body.VrfKey...), nil
	case *ledger.ConwayBlock:
		bodyHex, err := EncodeNativeVerifiedBlockBodyHex(
			len(block.TransactionBodies),
			func(idx int) []byte {
				return block.TransactionBodies[idx].Cbor()
			},
			func(idx int) []byte {
				return block.TransactionWitnessSets[idx].Cbor()
			},
			transactionMetadataValues(block.TransactionMetadataSet, len(block.TransactionBodies)),
		)
		if err != nil {
			return "", "", nil, err
		}
		return hex.EncodeToString(block.BlockHeader.Cbor()), bodyHex, append([]byte(nil), block.BlockHeader.Body.VrfKey...), nil
	case *rawBabbageBlock:
		return BuildBlockVerificationArtifacts(block.BabbageBlock)
	case *rawConwayBlock:
		return BuildBlockVerificationArtifacts(block.ConwayBlock)
	default:
		return "", "", nil, fmt.Errorf("unsupported block era %T", decodedBlock)
	}
}

func VerifyNativeBlock(
	decodedBlock ledger.Block,
	epochNonce []byte,
	slotsPerKesPeriod uint64,
	maxKesEvolutions uint64,
	leaderParameters PraosLeaderEligibilityParameters,
) (valid bool, result NativeBlockVerificationResult, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			valid = false
			result = NativeBlockVerificationResult{}
			err = fmt.Errorf("native block verification panicked: %v", recovered)
		}
	}()

	header, err := nativeBabbageHeader(decodedBlock)
	if err != nil {
		return false, NativeBlockVerificationResult{}, err
	}

	isHeaderValid, result, err := verifyNativeHeader(
		header,
		epochNonce,
		slotsPerKesPeriod,
		maxKesEvolutions,
		leaderParameters,
	)
	if err != nil {
		return false, NativeBlockVerificationResult{}, err
	}

	isBodyValid, err := verifyNativeBlockBody(decodedBlock, header.Body.BlockBodyHash.String())
	if err != nil {
		return false, NativeBlockVerificationResult{}, err
	}

	return isHeaderValid && isBodyValid, result, nil
}

// VerifyNativeHeader authenticates the signed Cardano header without requiring
// the body preimage. The signed body hash remains available through
// HeaderBodyHash. Body consumers must also authenticate its raw commitment,
// using BlockEnvelope.VerifyBodyCommitment before full decoding or VerifyNativeBlock
// when the block has already been decoded.
func VerifyNativeHeader(
	header *ledger.BabbageBlockHeader,
	epochNonce []byte,
	slotsPerKesPeriod uint64,
	maxKesEvolutions uint64,
	leaderParameters PraosLeaderEligibilityParameters,
) (valid bool, result NativeBlockVerificationResult, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			valid = false
			result = NativeBlockVerificationResult{}
			err = fmt.Errorf("native header verification panicked: %v", recovered)
		}
	}()

	return verifyNativeHeader(header, epochNonce, slotsPerKesPeriod, maxKesEvolutions, leaderParameters)
}

// AcceptedNativeHeaderResult returns the result VerifyNativeHeader produced when
// it accepted this header, without repeating the signature, KES and VRF checks.
// Use it only for a header that already passed native verification.
func AcceptedNativeHeaderResult(header *ledger.BabbageBlockHeader) NativeBlockVerificationResult {
	return NativeBlockVerificationResult{
		VrfKey:                               append([]byte(nil), header.Body.VrfKey...),
		VerifiedVrfOutput:                    bytes.Clone(header.Body.VrfResult.Output),
		OperationalCertificateSequenceNumber: uint64(header.Body.OpCert.SequenceNumber),
	}
}

// AcceptedNativeBlockResult is AcceptedNativeHeaderResult for a block that
// VerifyNativeBlock already accepted.
func AcceptedNativeBlockResult(decodedBlock ledger.Block) (NativeBlockVerificationResult, error) {
	header, err := nativeBabbageHeader(decodedBlock)
	if err != nil {
		return NativeBlockVerificationResult{}, err
	}
	return AcceptedNativeHeaderResult(header), nil
}

func verifyNativeHeader(
	header *ledger.BabbageBlockHeader,
	epochNonce []byte,
	slotsPerKesPeriod uint64,
	maxKesEvolutions uint64,
	leaderParameters PraosLeaderEligibilityParameters,
) (bool, NativeBlockVerificationResult, error) {
	opCertSequenceNumber, err := verifyOperationalCertificate(
		header,
		slotsPerKesPeriod,
		maxKesEvolutions,
	)
	if err != nil {
		return false, NativeBlockVerificationResult{}, err
	}

	isKesValid, err := ledger.VerifyKes(header, slotsPerKesPeriod)
	if err != nil {
		return false, NativeBlockVerificationResult{}, fmt.Errorf("KES invalid: %w", err)
	}

	vrfOutputBytes := header.Body.VrfResult.Output
	vrfProofBytes := header.Body.VrfResult.Proof
	if len(vrfOutputBytes) == 0 || len(vrfProofBytes) == 0 {
		return false, NativeBlockVerificationResult{}, fmt.Errorf("invalid VRF result shape")
	}

	vrfKeyBytes := append([]byte(nil), header.Body.VrfKey...)
	seed, err := vrf.MkInputVrf(int64(header.Body.Slot), epochNonce)
	if err != nil {
		return false, NativeBlockVerificationResult{}, fmt.Errorf("VRF seed invalid: %w", err)
	}
	output, err := vrf.VerifyAndHash(vrfKeyBytes, vrfProofBytes, seed)
	if err != nil {
		return false, NativeBlockVerificationResult{}, fmt.Errorf("VRF invalid: %w", err)
	}
	isVrfValid := bytes.Equal(output, vrfOutputBytes)
	if !isVrfValid {
		return false, NativeBlockVerificationResult{}, nil
	}

	isLeaderEligible, err := IsPraosLeaderEligible(
		vrfOutputBytes,
		leaderParameters.StakeNumerator,
		leaderParameters.StakeDenominator,
		leaderParameters.ActiveSlotNumerator,
		leaderParameters.ActiveSlotDenominator,
	)
	if err != nil {
		return false, NativeBlockVerificationResult{}, fmt.Errorf("Praos leader eligibility invalid: %w", err)
	}
	if !isLeaderEligible {
		return false, NativeBlockVerificationResult{}, fmt.Errorf("Praos leadership threshold not met")
	}

	return isKesValid, NativeBlockVerificationResult{
		VrfKey:                               vrfKeyBytes,
		VerifiedVrfOutput:                    bytes.Clone(vrfOutputBytes),
		OperationalCertificateSequenceNumber: opCertSequenceNumber,
	}, nil
}

func verifyOperationalCertificate(
	header *ledger.BabbageBlockHeader,
	slotsPerKesPeriod uint64,
	maxKesEvolutions uint64,
) (uint64, error) {
	if header == nil {
		return 0, fmt.Errorf("operational certificate header is nil")
	}
	if slotsPerKesPeriod == 0 {
		return 0, fmt.Errorf("slots per KES period must be greater than zero")
	}
	if maxKesEvolutions == 0 || maxKesEvolutions > maxSupportedKesEvolutions {
		return 0, fmt.Errorf(
			"max KES evolutions must be between 1 and %d",
			maxSupportedKesEvolutions,
		)
	}

	opCert := header.Body.OpCert
	if len(opCert.HotVkey) != ed25519.PublicKeySize {
		return 0, fmt.Errorf(
			"operational certificate hot KES key must be %d bytes, got %d",
			ed25519.PublicKeySize,
			len(opCert.HotVkey),
		)
	}
	if len(opCert.Signature) != ed25519.SignatureSize {
		return 0, fmt.Errorf(
			"operational certificate signature must be %d bytes, got %d",
			ed25519.SignatureSize,
			len(opCert.Signature),
		)
	}

	currentKesPeriod := header.Body.Slot / slotsPerKesPeriod
	startKesPeriod := uint64(opCert.KesPeriod)
	if currentKesPeriod < startKesPeriod {
		return 0, fmt.Errorf(
			"operational certificate starts at KES period %d after current KES period %d",
			startKesPeriod,
			currentKesPeriod,
		)
	}
	if currentKesPeriod-startKesPeriod >= maxKesEvolutions {
		return 0, fmt.Errorf(
			"operational certificate expired at current KES period %d (start %d, max evolutions %d)",
			currentKesPeriod,
			startKesPeriod,
			maxKesEvolutions,
		)
	}

	sequenceNumber := uint64(opCert.SequenceNumber)
	signable := operationalCertificateSignableBytes(
		opCert.HotVkey,
		sequenceNumber,
		startKesPeriod,
	)
	if !ed25519.Verify(header.Body.IssuerVkey[:], signable, opCert.Signature) {
		return 0, fmt.Errorf("operational certificate cold-key signature is invalid")
	}

	return sequenceNumber, nil
}

func operationalCertificateSignableBytes(
	hotVkey []byte,
	sequenceNumber uint64,
	startKesPeriod uint64,
) []byte {
	signable := make([]byte, ed25519.PublicKeySize+8+8)
	copy(signable, hotVkey)
	binary.BigEndian.PutUint64(signable[ed25519.PublicKeySize:], sequenceNumber)
	binary.BigEndian.PutUint64(signable[ed25519.PublicKeySize+8:], startKesPeriod)
	return signable
}

func nativeBabbageHeader(decodedBlock ledger.Block) (*ledger.BabbageBlockHeader, error) {
	switch block := decodedBlock.(type) {
	case *ledger.BabbageBlock:
		return block.BlockHeader, nil
	case *ledger.ConwayBlock:
		return &block.BlockHeader.BabbageBlockHeader, nil
	case *ledger.DijkstraBlock:
		if !dijkstraRehearsal || block.BlockHeader == nil || len(block.BlockHeader.LeiosHeaderExtension) != 0 {
			return nil, fmt.Errorf("expected a Dijkstra Praos header")
		}
		return &block.BlockHeader.BabbageBlockHeader, nil
	case *rawBabbageBlock:
		return block.BlockHeader, nil
	case *rawConwayBlock:
		return &block.BlockHeader.BabbageBlockHeader, nil
	default:
		return nil, fmt.Errorf("unsupported block era %T", decodedBlock)
	}
}

func verifyNativeBlockBody(decodedBlock ledger.Block, blockBodyHashHex string) (bool, error) {
	if block, ok := decodedBlock.(*ledger.DijkstraBlock); dijkstraRehearsal && ok {
		if err := validateDijkstraBody(block); err != nil {
			return false, err
		}
		return dijkstraBody(block.BlockBody.Cbor()).verifyCommitment(blockBodyHashHex)
	}
	if rawBlock, ok := decodedBlock.(rawBodyBlock); ok {
		return rawBlock.rawBlockBodyFields().verifyCommitment(blockBodyHashHex)
	}

	_, bodyCborHex, _, err := BuildBlockVerificationArtifacts(decodedBlock)
	if err != nil {
		return false, fmt.Errorf("failed to build native verification payload: %w", err)
	}
	isBodyValid, err := ledger.VerifyBlockBody(bodyCborHex, blockBodyHashHex, nil)
	if err != nil {
		return false, fmt.Errorf("VerifyBlockBody error: %w", err)
	}
	return isBodyValid, nil
}

func (fields rawBlockBodyFields) verifyCommitment(blockBodyHashHex string) (bool, error) {
	blockBodyHash, err := hex.DecodeString(blockBodyHashHex)
	if err != nil {
		return false, fmt.Errorf("block body hash decode error: %w", err)
	}

	witnesses := blake2b.Sum256(fields.transactionWitnessSets)
	metadata := blake2b.Sum256(fields.transactionMetadataSet)
	calculated := bodyCommitment(fields.transactionBodies, witnesses[:], metadata[:], fields.invalidTransactions)
	return bytes.Equal(calculated[:], blockBodyHash), nil
}

func bodyCommitment(transactions, witnessesHash, metadataHash, invalid []byte) [32]byte {
	bodies := blake2b.Sum256(transactions)
	indices := blake2b.Sum256(invalid)
	var preimage [128]byte
	copy(preimage[:32], bodies[:])
	copy(preimage[32:64], witnessesHash)
	copy(preimage[64:96], metadataHash)
	copy(preimage[96:], indices[:])
	return blake2b.Sum256(preimage[:])
}

func EncodeNativeVerifiedBlockBodyHex(
	txCount int,
	bodyCborAt func(int) []byte,
	witnessCborAt func(int) []byte,
	transactionMetadataSet map[uint]*cbor.LazyValue,
) (string, error) {
	txsRaw := make([][]string, 0, txCount)
	for idx := 0; idx < txCount; idx++ {
		auxHex := ""
		if transactionMetadataSet != nil && transactionMetadataSet[uint(idx)] != nil {
			auxHex = hex.EncodeToString(untagNativeVerifiedMetadata(transactionMetadataSet[uint(idx)].Cbor()))
		}
		txsRaw = append(txsRaw, []string{
			hex.EncodeToString(bodyCborAt(idx)),
			hex.EncodeToString(witnessCborAt(idx)),
			auxHex,
		})
	}

	bodyCbor, err := cbor.Encode(txsRaw)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(bodyCbor), nil
}

func untagNativeVerifiedMetadata(metadataCbor []byte) []byte {
	// ledger.VerifyBlockBody wraps auxiliary data in CBOR tag 259 before hashing.
	// gouroboros stores block metadata with the tag already present, so pass only
	// the tag content to avoid double-tagging metadata-bearing blocks.
	const auxDataTag259Prefix = "\xd9\x01\x03"
	if bytes.HasPrefix(metadataCbor, []byte(auxDataTag259Prefix)) {
		return metadataCbor[len(auxDataTag259Prefix):]
	}
	return metadataCbor
}

func decodeRawBodyBlock(blockCbor []byte) (ledger.Block, error) {
	fields, bodyFields, err := rawBlockFields(blockCbor)
	if err != nil {
		return nil, err
	}

	if block, err := decodeRawConwayBlock(blockCbor, fields, bodyFields); err == nil {
		return block, nil
	}
	return decodeRawBabbageBlock(blockCbor, fields, bodyFields)
}

func rawBlockFields(blockCbor []byte) ([]fxcbor.RawMessage, rawBlockBodyFields, error) {
	var fields []fxcbor.RawMessage
	decodedBytes, err := cbor.Decode(blockCbor, &fields)
	if err != nil {
		return nil, rawBlockBodyFields{}, err
	}
	if decodedBytes != len(blockCbor) {
		return nil, rawBlockBodyFields{}, errors.New("unexpected trailing block data")
	}
	if len(fields) != 5 {
		return nil, rawBlockBodyFields{}, fmt.Errorf("expected 5 block fields, got %d", len(fields))
	}

	bodyFields := rawBlockBodyFields{
		transactionBodies:      cloneRawMessage(fields[1]),
		transactionWitnessSets: cloneRawMessage(fields[2]),
		transactionMetadataSet: cloneRawMessage(fields[3]),
		invalidTransactions:    cloneRawMessage(fields[4]),
	}

	return fields, bodyFields, nil
}

func decodeRawBabbageBlock(
	blockCbor []byte,
	fields []fxcbor.RawMessage,
	bodyFields rawBlockBodyFields,
) (ledger.Block, error) {
	header, err := ledger.NewBabbageBlockHeaderFromCbor(fields[0])
	if err != nil {
		return nil, err
	}
	transactionBodies, err := decodeBabbageTransactionBodies(fields[1])
	if err != nil {
		return nil, fmt.Errorf("decode Babbage transaction bodies: %w", err)
	}
	transactionWitnessSets, err := decodeBabbageWitnessSets(fields[2], len(transactionBodies))
	if err != nil {
		return nil, fmt.Errorf("decode Babbage witness sets: %w", err)
	}
	transactionMetadataSet, err := decodeTransactionMetadataSet(fields[3])
	if err != nil {
		return nil, fmt.Errorf("decode Babbage metadata set: %w", err)
	}
	invalidTransactions, err := decodeInvalidTransactions(fields[4], len(transactionBodies))
	if err != nil {
		return nil, fmt.Errorf("decode Babbage invalid transactions: %w", err)
	}
	legacyDatums := extractLegacyInlineDatums(fields[1])
	legacyCollateralDatums := extractLegacyCollateralDatums(fields[1])

	block := &ledger.BabbageBlock{
		BlockHeader:            header,
		TransactionBodies:      transactionBodies,
		TransactionWitnessSets: transactionWitnessSets,
		TransactionMetadataSet: transactionMetadataSet,
		InvalidTransactions:    invalidTransactions,
	}
	block.SetCbor(blockCbor)
	return &rawBabbageBlock{
		BabbageBlock:           block,
		bodyFields:             bodyFields,
		legacyDatums:           legacyDatums,
		legacyCollateralDatums: legacyCollateralDatums,
	}, nil
}

func extractLegacyInlineDatums(rawBodies []byte) [][]*common.Datum {
	var bodyMessages []fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawBodies, &bodyMessages); err != nil {
		return nil
	}
	result := make([][]*common.Datum, len(bodyMessages))
	for txIndex, bodyMessage := range bodyMessages {
		var bodyFields map[uint]fxcbor.RawMessage
		if rawBlockDecMode.Unmarshal(bodyMessage, &bodyFields) != nil {
			continue
		}
		var outputs []fxcbor.RawMessage
		if rawBlockDecMode.Unmarshal(bodyFields[1], &outputs) != nil {
			continue
		}
		result[txIndex] = make([]*common.Datum, len(outputs))
		for outputIndex, outputMessage := range outputs {
			var outputFields map[uint]fxcbor.RawMessage
			if rawBlockDecMode.Unmarshal(outputMessage, &outputFields) != nil {
				continue
			}
			var datumOption []fxcbor.RawMessage
			if rawBlockDecMode.Unmarshal(outputFields[2], &datumOption) != nil || len(datumOption) != 2 {
				continue
			}
			var wrapped cbor.WrappedCbor
			if _, err := cbor.Decode(datumOption[1], &wrapped); err != nil {
				continue
			}
			datum := &common.Datum{}
			datum.SetCborReference(wrapped.Bytes())
			result[txIndex][outputIndex] = datum
		}
	}
	return result
}

func extractLegacyCollateralDatums(rawBodies []byte) []*common.Datum {
	var bodyMessages []fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawBodies, &bodyMessages); err != nil {
		return nil
	}
	result := make([]*common.Datum, len(bodyMessages))
	for txIndex, bodyMessage := range bodyMessages {
		var bodyFields map[uint]fxcbor.RawMessage
		if rawBlockDecMode.Unmarshal(bodyMessage, &bodyFields) != nil {
			continue
		}
		var outputFields map[uint]fxcbor.RawMessage
		if rawBlockDecMode.Unmarshal(bodyFields[16], &outputFields) != nil {
			continue
		}
		var datumOption []fxcbor.RawMessage
		if rawBlockDecMode.Unmarshal(outputFields[2], &datumOption) != nil || len(datumOption) != 2 {
			continue
		}
		var wrapped cbor.WrappedCbor
		if _, err := cbor.Decode(datumOption[1], &wrapped); err != nil {
			continue
		}
		datum := &common.Datum{}
		datum.SetCborReference(wrapped.Bytes())
		result[txIndex] = datum
	}
	return result
}

func decodeRawConwayBlock(
	blockCbor []byte,
	fields []fxcbor.RawMessage,
	bodyFields rawBlockBodyFields,
) (ledger.Block, error) {
	header, err := ledger.NewConwayBlockHeaderFromCbor(fields[0])
	if err != nil {
		return nil, err
	}
	transactionBodies, err := decodeConwayTransactionBodies(fields[1])
	if err != nil {
		return nil, fmt.Errorf("decode Conway transaction bodies: %w", err)
	}
	transactionWitnessSets, err := decodeConwayWitnessSets(fields[2], len(transactionBodies))
	if err != nil {
		return nil, fmt.Errorf("decode Conway witness sets: %w", err)
	}
	transactionMetadataSet, err := decodeTransactionMetadataSet(fields[3])
	if err != nil {
		return nil, fmt.Errorf("decode Conway metadata set: %w", err)
	}
	invalidTransactions, err := decodeInvalidTransactions(fields[4], len(transactionBodies))
	if err != nil {
		return nil, fmt.Errorf("decode Conway invalid transactions: %w", err)
	}

	block := &ledger.ConwayBlock{
		BlockHeader:            header,
		TransactionBodies:      transactionBodies,
		TransactionWitnessSets: transactionWitnessSets,
		TransactionMetadataSet: transactionMetadataSet,
		InvalidTransactions:    invalidTransactions,
	}
	block.SetCbor(blockCbor)
	return &rawConwayBlock{
		ConwayBlock: block,
		bodyFields:  bodyFields,
	}, nil
}

func decodeBabbageTransactionBodies(rawBodies []byte) ([]ledger.BabbageTransactionBody, error) {
	var bodyMessages []fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawBodies, &bodyMessages); err != nil {
		return nil, err
	}

	transactionBodies := make([]ledger.BabbageTransactionBody, 0, len(bodyMessages))
	for idx, bodyMessage := range bodyMessages {
		body, err := ledger.NewBabbageTransactionBodyFromCbor(bodyMessage)
		if err != nil {
			if normalized, ok := stripInlineDatumOptions(bodyMessage); ok {
				body, err = ledger.NewBabbageTransactionBodyFromCbor(normalized)
				if err == nil {
					body.SetCborReference(bodyMessage)
				}
			}
		}
		if err != nil {
			return nil, fmt.Errorf("failed to decode Babbage tx body %d: %w", idx, err)
		}
		transactionBodies = append(transactionBodies, *body)
	}
	return transactionBodies, nil
}

func stripInlineDatumOptions(bodyCbor []byte) ([]byte, bool) {
	var bodyFields map[uint]fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(bodyCbor, &bodyFields); err != nil {
		return nil, false
	}
	changed := false
	for _, field := range []uint{1} {
		var outputs []fxcbor.RawMessage
		if err := rawBlockDecMode.Unmarshal(bodyFields[field], &outputs); err != nil {
			continue
		}
		for idx, outputCbor := range outputs {
			var outputFields map[uint]fxcbor.RawMessage
			if err := rawBlockDecMode.Unmarshal(outputCbor, &outputFields); err != nil {
				continue
			}
			if _, ok := outputFields[2]; ok {
				delete(outputFields, 2)
				stripped, err := fxcbor.Marshal(outputFields)
				if err != nil {
					return nil, false
				}
				outputs[idx] = stripped
				changed = true
			}
		}
		if changed {
			strippedOutputs, err := fxcbor.Marshal(outputs)
			if err != nil {
				return nil, false
			}
			bodyFields[field] = strippedOutputs
		}
	}
	if collateralReturn, ok := bodyFields[16]; ok {
		var outputFields map[uint]fxcbor.RawMessage
		if err := rawBlockDecMode.Unmarshal(collateralReturn, &outputFields); err == nil {
			if _, ok := outputFields[2]; ok {
				delete(outputFields, 2)
				stripped, err := fxcbor.Marshal(outputFields)
				if err != nil {
					return nil, false
				}
				bodyFields[16] = stripped
				changed = true
			}
		}
	}
	if !changed {
		return nil, false
	}
	strippedBody, err := fxcbor.Marshal(bodyFields)
	if err != nil {
		return nil, false
	}
	return strippedBody, true
}

func decodeConwayTransactionBodies(rawBodies []byte) ([]ledger.ConwayTransactionBody, error) {
	var bodyMessages []fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawBodies, &bodyMessages); err != nil {
		return nil, err
	}

	transactionBodies := make([]ledger.ConwayTransactionBody, 0, len(bodyMessages))
	for idx, bodyMessage := range bodyMessages {
		body, err := ledger.NewConwayTransactionBodyFromCbor(bodyMessage)
		if err != nil {
			return nil, fmt.Errorf("failed to decode Conway tx body %d: %w", idx, err)
		}
		transactionBodies = append(transactionBodies, *body)
	}
	return transactionBodies, nil
}

func decodeBabbageWitnessSets(rawWitnessSets []byte, txCount int) ([]ledger.BabbageTransactionWitnessSet, error) {
	if witnessSets, err := decodeBabbageWitnessSetArray(rawWitnessSets, txCount); err == nil {
		return witnessSets, nil
	} else {
		mapWitnessSets, mapErr := decodeBabbageWitnessSetMap(rawWitnessSets, txCount)
		if mapErr == nil {
			return mapWitnessSets, nil
		}
		return nil, fmt.Errorf("array form failed: %v; map form failed: %w", err, mapErr)
	}
}

func decodeConwayWitnessSets(rawWitnessSets []byte, txCount int) ([]ledger.ConwayTransactionWitnessSet, error) {
	var witnessMessages []fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawWitnessSets, &witnessMessages); err == nil {
		if len(witnessMessages) != txCount {
			return nil, fmt.Errorf("witness array length %d does not match tx count %d", len(witnessMessages), txCount)
		}
		witnessSets := make([]ledger.ConwayTransactionWitnessSet, txCount)
		for idx, witnessMessage := range witnessMessages {
			witnessSets[idx].SetCbor(witnessMessage)
		}
		return witnessSets, nil
	}

	var witnessMap map[uint]fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawWitnessSets, &witnessMap); err != nil {
		return nil, err
	}
	witnessSets := make([]ledger.ConwayTransactionWitnessSet, txCount)
	for idx := range witnessSets {
		witnessSets[idx].SetCbor([]byte{0xa0})
	}
	for _, txIndex := range deterministic.SortedKeys(witnessMap) {
		witnessMessage := witnessMap[txIndex]
		if txIndex >= uint(txCount) {
			return nil, fmt.Errorf("witness map index %d out of range for tx count %d", txIndex, txCount)
		}
		witnessSets[txIndex].SetCbor(witnessMessage)
	}
	return witnessSets, nil
}

func decodeBabbageWitnessSetArray(rawWitnessSets []byte, txCount int) ([]ledger.BabbageTransactionWitnessSet, error) {
	var witnessMessages []fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawWitnessSets, &witnessMessages); err != nil {
		return nil, err
	}
	if len(witnessMessages) != txCount {
		return nil, fmt.Errorf("witness array length %d does not match tx count %d", len(witnessMessages), txCount)
	}

	witnessSets := make([]ledger.BabbageTransactionWitnessSet, 0, len(witnessMessages))
	for idx, witnessMessage := range witnessMessages {
		witnessSet, err := decodeBabbageWitnessSet(idx, witnessMessage)
		if err != nil {
			return nil, err
		}
		witnessSets = append(witnessSets, witnessSet)
	}
	return witnessSets, nil
}

func decodeBabbageWitnessSetMap(rawWitnessSets []byte, txCount int) ([]ledger.BabbageTransactionWitnessSet, error) {
	var witnessMessages map[uint]fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawWitnessSets, &witnessMessages); err != nil {
		return nil, err
	}

	witnessSets := make([]ledger.BabbageTransactionWitnessSet, txCount)
	for idx := range witnessSets {
		witnessSets[idx].SetCbor([]byte{0xa0})
	}
	for _, txIndex := range deterministic.SortedKeys(witnessMessages) {
		witnessMessage := witnessMessages[txIndex]
		if txIndex >= uint(txCount) {
			return nil, fmt.Errorf("witness map index %d out of range for tx count %d", txIndex, txCount)
		}
		witnessSet, err := decodeBabbageWitnessSet(int(txIndex), witnessMessage)
		if err != nil {
			return nil, err
		}
		witnessSets[txIndex] = witnessSet
	}
	return witnessSets, nil
}

func decodeBabbageWitnessSet(idx int, rawWitnessSet []byte) (ledger.BabbageTransactionWitnessSet, error) {
	var witnessSet ledger.BabbageTransactionWitnessSet
	witnessSet.SetCbor(rawWitnessSet)
	return witnessSet, nil
}

func decodeTransactionMetadataSet(rawMetadataSet []byte) (common.TransactionMetadataSet, error) {
	var metadataSet common.TransactionMetadataSet
	if err := metadataSet.UnmarshalCBOR(rawMetadataSet); err != nil {
		return common.TransactionMetadataSet{}, err
	}
	return metadataSet, nil
}

func transactionMetadataValues(metadataSet common.TransactionMetadataSet, txCount int) map[uint]*cbor.LazyValue {
	values := make(map[uint]*cbor.LazyValue)
	for txIndex := uint(0); txIndex < uint(txCount); txIndex++ {
		metadataMessage, ok := metadataSet.GetRawMetadata(txIndex)
		if !ok {
			continue
		}
		metadata, err := decodeMetadataValue(txIndex, metadataMessage)
		if err == nil && metadata != nil {
			values[txIndex] = metadata
		}
	}
	return values
}

func decodeLegacyTransactionMetadataSet(rawMetadataSet []byte) (map[uint]*cbor.LazyValue, error) {
	var metadataMessages map[uint]fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawMetadataSet, &metadataMessages); err == nil {
		metadataSet := make(map[uint]*cbor.LazyValue, len(metadataMessages))
		for _, txIndex := range deterministic.SortedKeys(metadataMessages) {
			metadataMessage := metadataMessages[txIndex]
			metadata, err := decodeMetadataValue(txIndex, metadataMessage)
			if err != nil {
				return nil, err
			}
			if metadata != nil {
				metadataSet[txIndex] = metadata
			}
		}
		return metadataSet, nil
	}

	var metadataArray []fxcbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(rawMetadataSet, &metadataArray); err != nil {
		return nil, err
	}
	metadataSet := make(map[uint]*cbor.LazyValue, len(metadataArray))
	for txIndex, metadataMessage := range metadataArray {
		metadata, err := decodeMetadataValue(uint(txIndex), metadataMessage)
		if err != nil {
			return nil, err
		}
		if metadata != nil {
			metadataSet[uint(txIndex)] = metadata
		}
	}
	return metadataSet, nil
}

func decodeMetadataValue(txIndex uint, metadataMessage []byte) (*cbor.LazyValue, error) {
	if len(metadataMessage) == 0 || (len(metadataMessage) == 1 && metadataMessage[0] == 0xf6) {
		return nil, nil
	}
	metadata := cbor.LazyValue{}
	if err := metadata.UnmarshalCBOR(metadataMessage); err != nil {
		return nil, fmt.Errorf("failed to decode metadata for tx %d: %w", txIndex, err)
	}
	return &metadata, nil
}

func decodeInvalidTransactions(rawInvalidTransactions []byte, txCount int) ([]uint, error) {
	var invalidTransactions []uint
	if err := rawBlockDecMode.Unmarshal(rawInvalidTransactions, &invalidTransactions); err != nil {
		return nil, err
	}
	for _, index := range invalidTransactions {
		if index >= uint(txCount) {
			return nil, fmt.Errorf("invalid transaction index %d outside transaction list length %d", index, txCount)
		}
	}
	return invalidTransactions, nil
}

func cloneRawMessage(raw fxcbor.RawMessage) []byte {
	return append([]byte(nil), raw...)
}

func ExtractHostStateTxBodyCborFromAnchorBlock(
	anchorBlockCbor []byte,
	hostStateTxHash string,
) (txBodyCbor []byte, err error) {
	defer recoverDecodePanic(&txBodyCbor, &err)
	tx, _, err := findValidHostStateTransaction(anchorBlockCbor, hostStateTxHash)
	if err != nil {
		return nil, err
	}

	txBodyCbor, err = ExtractTransactionBodyCbor(tx)
	if err != nil {
		return nil, fmt.Errorf("failed to decode host state tx body: %w", err)
	}
	return txBodyCbor, nil
}

func findValidHostStateTransaction(
	anchorBlockCbor []byte,
	hostStateTxHash string,
) (ledger.Transaction, int, error) {
	if hostStateTxHash == "" {
		return nil, 0, fmt.Errorf("missing HostState transaction hash")
	}
	decodedBlock, err := DecodeLedgerBlock(anchorBlockCbor)
	if err != nil {
		return nil, 0, fmt.Errorf("failed to decode anchor block: %w", err)
	}

	return findValidHostStateTransactionInBlock(FullTransactionBlock(decodedBlock), hostStateTxHash)
}

// ExtractHostStateTxBodyCborFromBlock avoids decoding the authenticated body again.
func ExtractHostStateTxBodyCborFromBlock(block ledger.Block, hash string) ([]byte, error) {
	return FullTransactionBlock(block).HostStateTxBody(hash)
}

func (block *TransactionBlock) HostStateTxBody(hash string) (body []byte, err error) {
	defer recoverDecodePanic(&body, &err)
	tx, _, err := findValidHostStateTransactionInBlock(block, hash)
	if err != nil {
		return nil, err
	}
	return ExtractTransactionBodyCbor(tx)
}

func findValidHostStateTransactionInBlock(decodedBlock *TransactionBlock, hostStateTxHash string) (ledger.Transaction, int, error) {
	if decodedBlock == nil || hostStateTxHash == "" {
		return nil, 0, fmt.Errorf("missing HostState block or transaction hash")
	}

	for txIndex, tx := range decodedBlock.Transactions() {
		if strings.EqualFold(tx.Hash().String(), hostStateTxHash) {
			if transactionIndexIsInvalid(decodedBlock.full, uint(txIndex)) || !tx.IsValid() {
				return nil, 0, fmt.Errorf(
					"host state tx %s at block index %d is phase-2 invalid",
					hostStateTxHash,
					txIndex,
				)
			}
			return tx, txIndex, nil
		}
	}

	return nil, 0, fmt.Errorf("host state tx %s not found in authenticated anchor block", hostStateTxHash)
}

func transactionIndexIsInvalid(decodedBlock ledger.Block, txIndex uint) bool {
	var invalidTransactions []uint
	switch block := decodedBlock.(type) {
	case *rawBabbageBlock:
		invalidTransactions = block.InvalidTransactions
	case *rawConwayBlock:
		invalidTransactions = block.InvalidTransactions
	case *ledger.BabbageBlock:
		invalidTransactions = block.InvalidTransactions
	case *ledger.ConwayBlock:
		invalidTransactions = block.InvalidTransactions
	}

	for _, invalidTxIndex := range invalidTransactions {
		if invalidTxIndex == txIndex {
			return true
		}
	}
	return false
}

func ExtractTransactionBodyCbor(tx ledger.Transaction) ([]byte, error) {
	switch typedTx := tx.(type) {
	case *ledger.BabbageTransaction:
		return typedTx.Body.Cbor(), nil
	case *ledger.ConwayTransaction:
		return typedTx.Body.Cbor(), nil
	case *ledger.DijkstraTransaction:
		if !dijkstraRehearsal {
			return nil, fmt.Errorf("unsupported Dijkstra transaction")
		}
		return typedTx.Body.Cbor(), nil
	case legacyDatumTransaction:
		return ExtractTransactionBodyCbor(typedTx.Transaction)
	default:
		return nil, fmt.Errorf("unsupported anchor transaction type %T", tx)
	}
}
