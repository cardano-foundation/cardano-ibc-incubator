package probabilisticcore

import (
	"bytes"
	"crypto/ed25519"
	"errors"
	"slices"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/ledger/common"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

// The experimental witness discloses every transaction body in its original
// encoding. Only the witness sets and auxiliary data are replaced by hashes.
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
		return append([]byte{0x58, 32}, hash[:]...) // CBOR byte string of length 32
	}
	return blockOpening{
		Version:             1,
		Header:              e.Header().Cbor(),
		Transactions:        e.body.transactionBodies,
		WitnessHash:         digest(e.body.transactionWitnessSets),
		AuxiliaryHash:       digest(e.body.transactionMetadataSet),
		InvalidTransactions: e.body.invalidTransactions,
	}
}

// Keep a separate type so that a partial disclosure cannot pass as a ledger.Block.
type openedBody struct {
	header     *ledger.BabbageBlockHeader
	bodies     []common.TransactionBody
	invalid    []uint
	legacy     [][]*common.Datum
	collateral []*common.Datum
}

var errPoolWitnessesRequired = errors.New("pool certificate requires the complete witness sets")

// As in BlockEnvelope.VerifyBodyCommitment, the caller must authenticate the header separately.
func (w blockOpening) verifyCommitment(header *ledger.BabbageBlockHeader) error {
	for _, d := range []cbor.RawMessage{w.WitnessHash, w.AuxiliaryHash} {
		if len(d) != 34 || d[0] != 0x58 || d[1] != 32 {
			return errors.New("expected a 32-byte digest")
		}
	}
	bodies := blake2b.Sum256(w.Transactions)
	invalid := blake2b.Sum256(w.InvalidTransactions)
	preimage := make([]byte, 0, 4*blake2b.Size256)
	preimage = append(preimage, bodies[:]...)
	preimage = append(preimage, w.WitnessHash[2:]...)
	preimage = append(preimage, w.AuxiliaryHash[2:]...)
	preimage = append(preimage, invalid[:]...)
	got := blake2b.Sum256(preimage)
	if !bytes.Equal(got[:], header.Body.BlockBodyHash.Bytes()) {
		return errors.New("block body commitment mismatch")
	}
	return nil
}

func decodeBlockOpening(raw []byte) (result *openedBody, err error) {
	defer recoverDecodePanic(&result, &err)
	if err := validateBlockCBOR(raw); err != nil {
		return nil, err
	}
	var w blockOpening
	if err := rawBlockDecMode.Unmarshal(raw, &w); err != nil {
		return nil, err
	}
	if w.Version != 1 {
		return nil, errors.New("unsupported block opening version")
	}
	header, err := DecodeLedgerHeader(w.Header)
	if err != nil {
		return nil, err
	}
	if err := w.verifyCommitment(header); err != nil {
		return nil, err
	}

	// Apply the same minimum size check as validateBlockDecodeShape before
	// allocating a typed transaction body for each element.
	var txs []cbor.RawMessage
	if err := rawBlockDecMode.Unmarshal(w.Transactions, &txs); err != nil {
		return nil, err
	}
	for _, tx := range txs {
		if len(tx) < 7 {
			return nil, errors.New("short transaction body")
		}
	}
	invalid, err := decodeInvalidTransactions(w.InvalidTransactions, len(txs))
	if err != nil {
		return nil, err
	}
	b := &openedBody{header: header, invalid: invalid, bodies: make([]common.TransactionBody, len(txs))}
	if conway, err := decodeConwayTransactionBodies(w.Transactions); err == nil {
		for i := range conway {
			b.bodies[i] = &conway[i]
		}
	} else {
		babbage, err := decodeBabbageTransactionBodies(w.Transactions)
		if err != nil {
			return nil, err
		}
		for i := range babbage {
			b.bodies[i] = &babbage[i]
		}
		b.legacy = extractLegacyInlineDatums(w.Transactions)
		b.collateral = extractLegacyCollateralDatums(w.Transactions)
	}
	// Only phase-two-valid registrations and retirements need operator or
	// owner signatures. Decide from the committed bodies and invalid indices.
	for i, tx := range b.bodies {
		if slices.Contains(invalid, uint(i)) {
			continue
		}
		for _, cert := range tx.Certificates() {
			switch cert.(type) {
			case *ledger.PoolRegistrationCertificate, *ledger.PoolRetirementCertificate:
				return nil, errPoolWitnessesRequired
			}
		}
	}
	return b, nil
}

// Mirror the existing legacy datum handling for normal outputs and collateral.
func (b *openedBody) produced(j int, valid bool) []common.TransactionOutput {
	body := b.bodies[j]
	if !valid {
		out := body.CollateralReturn()
		if out == nil {
			return nil
		}
		if j < len(b.collateral) && b.collateral[j] != nil {
			out = legacyDatumOutput{out, b.collateral[j]}
		}
		return []common.TransactionOutput{out}
	}
	outputs := body.Outputs()
	if j < len(b.legacy) {
		for k, d := range b.legacy[j] {
			if d != nil && k < len(outputs) {
				outputs[k] = legacyDatumOutput{outputs[k], d}
			}
		}
	}
	return outputs
}

// Compare what the packet scanner reads, including collateral on invalid transactions.
func checkOpeningProjection(t testing.TB, full ledger.Block, b *openedBody) {
	t.Helper()
	require.Equal(t, full.Hash(), b.header.Hash())
	txs := full.Transactions()
	require.Len(t, b.bodies, len(txs))
	for j, tx := range txs {
		body := b.bodies[j]
		require.Equal(t, tx.Hash(), body.Id())
		valid := !slices.Contains(b.invalid, uint(j))
		require.Equal(t, tx.IsValid(), valid)
		require.Len(t, body.Certificates(), len(tx.Certificates()))
		inputs := body.Inputs()
		if !valid {
			inputs = body.Collateral()
		}
		outputs := b.produced(j, valid)
		consumed, produced := tx.Consumed(), tx.Produced()
		require.Len(t, inputs, len(consumed))
		for k, in := range inputs {
			require.Equal(t, consumed[k].Id(), in.Id())
			require.Equal(t, consumed[k].Index(), in.Index())
		}
		require.Len(t, outputs, len(produced))
		for k, out := range outputs {
			expected := produced[k].Output
			require.Equal(t, expected.Cbor(), out.Cbor())
			require.Equal(t, expected.Datum() == nil, out.Datum() == nil)
			if expected.Datum() != nil {
				require.Equal(t, expected.Datum().Cbor(), out.Datum().Cbor())
			}
		}
	}
}

func TestBlockOpeningRejectsChangedFields(t *testing.T) {
	env, err := DecodeBlockEnvelope(readBlockFixture(t, "testdata/conway_block.hex"))
	require.NoError(t, err)
	for _, tc := range []struct {
		name   string
		change func(*blockOpening)
		want   string
	}{
		{"version", func(w *blockOpening) { w.Version++ }, "unsupported block opening version"},
		{"missing bodies", func(w *blockOpening) { w.Transactions = cbor.RawMessage{0x80} }, "commitment mismatch"},
		{"witness hash", func(w *blockOpening) { w.WitnessHash[2] ^= 1 }, "commitment mismatch"},
		{"auxiliary hash", func(w *blockOpening) { w.AuxiliaryHash[2] ^= 1 }, "commitment mismatch"},
		{"invalid indices", func(w *blockOpening) { w.InvalidTransactions = cbor.RawMessage{0x81, 0} }, "commitment mismatch"},
		{"short digest", func(w *blockOpening) { w.WitnessHash = cbor.RawMessage{0x40} }, "expected a 32-byte digest"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := makeBlockOpening(env)
			tc.change(&w)
			wire, err := cbor.Encode(w)
			require.NoError(t, err)
			_, err = decodeBlockOpening(wire)
			require.ErrorContains(t, err, tc.want)
		})
	}
	wire, err := cbor.Encode(makeBlockOpening(env))
	require.NoError(t, err)
	_, err = decodeBlockOpening(append(bytes.Clone(wire), 0))
	require.Error(t, err)
	_, err = decodeBlockOpening(wire[:len(wire)-1])
	require.Error(t, err)
}

func TestBlockOpeningRequiresPoolWitnesses(t *testing.T) {
	key := ed25519.NewKeyFromSeed(make([]byte, ed25519.SeedSize))
	id := ledger.IssuerVkey(key.Public().(ed25519.PublicKey)).Hash()
	reward := make([]byte, 29)
	reward[0] = 0xe0
	registration := []any{uint64(3), id.Bytes(), make([]byte, 32), uint64(0), uint64(0),
		cbor.Tag{Number: 30, Content: []uint64{0, 1}}, reward, [][]byte{id.Bytes()}, []any{}, nil}
	retirement := []any{uint64(4), id.Bytes(), uint64(9)}
	for _, cert := range []any{registration, retirement} {
		for _, invalid := range []bool{false, true} {
			raw := poolCertificateBlock(t, []any{cert}, []ed25519.PrivateKey{key}, invalid)
			env, err := DecodeBlockEnvelope(raw)
			require.NoError(t, err)
			wire, err := cbor.Encode(makeBlockOpening(env))
			require.NoError(t, err)
			full, err := DecodeLedgerBlock(raw)
			require.NoError(t, err)
			applied, err := AuthenticatedPoolCertificates(full)
			require.NoError(t, err)
			_, err = decodeBlockOpening(wire)
			if invalid {
				require.Empty(t, applied)
				require.NoError(t, err)
			} else {
				require.Len(t, applied, 1)
				require.ErrorIs(t, err, errPoolWitnessesRequired)
			}
		}
	}
}
