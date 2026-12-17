package probabilisticcore

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"fmt"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/stretchr/testify/require"
)

func makeBlockOpening(e *BlockEnvelope) blockOpening {
	return e.body.(rawBlockBodyFields).opening(e.header)
}

func TestBlockOpeningGatewayVectors(t *testing.T) {
	for _, tc := range []struct{ name, digest string }{
		{"babbage", "93f43578ef5db90ff362ab8ea01b4226c18e99752ea8f230bb4d75e781a0d660"},
		{"conway", "f29381208ef978b048ab2ca3ab955f5571826c8e5cbeba3783cdef458d616ace"},
	} {
		raw := readBlockFixture(t, "testdata/"+tc.name+"_block.hex")
		wire, err := EncodeBlockOpening(raw)
		require.NoError(t, err)
		require.Equal(t, tc.digest, fmt.Sprintf("%x", sha256.Sum256(wire)))
		compareOpening(t, raw, wire)
		_, err = DecodeBlockEnvelope(wire)
		require.Error(t, err)
		_, err = DecodeOpeningEnvelope(raw)
		require.Error(t, err)
	}
}

func compareOpening(t *testing.T, raw, wire []byte) {
	t.Helper()
	full, err := DecodeLedgerBlock(raw)
	require.NoError(t, err)
	opened, err := DecodeBlockOpening(wire)
	require.NoError(t, err)
	require.Equal(t, full.Hash(), opened.Hash())
	certs, err := AuthenticatedPoolCertificates(full)
	require.NoError(t, err)
	require.Equal(t, certs, opened.PoolCertificates())
	expected, actual := full.Transactions(), opened.Transactions()
	require.Len(t, actual, len(expected))
	for i, tx := range expected {
		got := actual[i]
		require.Equal(t, tx.Hash(), got.Hash())
		require.Equal(t, tx.IsValid(), got.IsValid())
		require.Equal(t, tx.Consumed(), got.Consumed())
		wantOutputs, gotOutputs := tx.Produced(), got.Produced()
		require.Len(t, gotOutputs, len(wantOutputs))
		for j, u := range wantOutputs {
			want, got := u.Output, gotOutputs[j].Output
			require.Equal(t, want.Datum() == nil, got.Datum() == nil)
			if want.Datum() != nil {
				require.Equal(t, want.Datum().Cbor(), got.Datum().Cbor())
			}
			if _, legacy := got.(legacyDatumOutput); legacy {
				// Legacy datum reconstruction can change the order of map keys.
				var a, b map[uint]cbor.RawMessage
				require.NoError(t, rawBlockDecMode.Unmarshal(want.Cbor(), &a))
				require.NoError(t, rawBlockDecMode.Unmarshal(got.Cbor(), &b))
				require.Equal(t, a, b)
			} else {
				require.Equal(t, want.Cbor(), got.Cbor())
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
		{"witness hash", func(w *blockOpening) { w.Witnesses[2] ^= 1 }, "commitment mismatch"},
		{"auxiliary hash", func(w *blockOpening) { w.AuxiliaryHash[2] ^= 1 }, "commitment mismatch"},
		{"invalid indices", func(w *blockOpening) { w.InvalidTransactions = cbor.RawMessage{0x81, 0} }, "commitment mismatch"},
		{"short digest", func(w *blockOpening) { w.Witnesses = cbor.RawMessage{0x40} }, "expected a 32-byte digest"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := makeBlockOpening(env)
			tc.change(&w)
			wire, err := cbor.Encode(w)
			require.NoError(t, err)
			_, err = DecodeBlockOpening(wire)
			require.ErrorContains(t, err, tc.want)
		})
	}
	wire, err := cbor.Encode(makeBlockOpening(env))
	require.NoError(t, err)
	_, err = DecodeBlockOpening(append(bytes.Clone(wire), 0))
	require.Error(t, err)
	_, err = DecodeBlockOpening(wire[:len(wire)-1])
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
			selected, err := EncodeBlockOpening(raw)
			require.NoError(t, err)
			compareOpening(t, raw, selected)
			disclosed := makeBlockOpening(env)
			disclosed.Witnesses = env.body.(rawBlockBodyFields).transactionWitnessSets
			withWitnesses, err := cbor.Encode(disclosed)
			require.NoError(t, err)
			if invalid {
				require.Empty(t, applied)
				require.Equal(t, wire, selected)
				_, err = DecodeBlockOpening(withWitnesses)
				require.ErrorContains(t, err, "witness sets must be hashed")
				continue
			}
			require.Len(t, applied, 1)
			require.Equal(t, withWitnesses, selected)
			_, err = DecodeBlockOpening(wire)
			require.ErrorIs(t, err, errPoolWitnessesRequired)
			disclosed.Witnesses[len(disclosed.Witnesses)-1] ^= 1
			tampered, err := cbor.Encode(disclosed)
			require.NoError(t, err)
			_, err = DecodeBlockOpening(tampered)
			require.ErrorContains(t, err, "commitment mismatch")
		}
	}
}
