//go:build cardano_dijkstra_rehearsal

package probabilisticcore

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"testing"

	ledgercbor "github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

func dijkstraFixture(t *testing.T, prev PacketStateSnapshot, body any) []byte {
	t.Helper()
	encoded, err := cbor.Marshal(body)
	require.NoError(t, err)
	hash := blake2b.Sum256(encoded)
	header := fixtureHeader()
	header.Body.BlockBodyHash = ledger.NewBlake2b256(hash[:])
	header.Body.BlockBodySize = uint64(len(encoded))
	header.Body.BlockNumber = prev.Height + 1
	parent, err := hex.DecodeString(prev.BlockHash)
	require.NoError(t, err)
	header.Body.PrevHash = ledger.NewBlake2b256(parent)
	header.Body.ProtoVersion.Major = 12
	rawHeader, err := ledgercbor.Encode(header)
	require.NoError(t, err)
	raw, err := cbor.Marshal([]cbor.RawMessage{rawHeader, encoded})
	require.NoError(t, err)
	return raw
}

func openedSnapshotBlock(t *testing.T, raw []byte) *TransactionBlock {
	t.Helper()
	wire, err := EncodeBlockOpening(raw)
	require.NoError(t, err)
	opened, err := DecodeBlockOpening(wire)
	require.NoError(t, err)
	return opened
}

// Build the candidate witness independently so malformed inputs also reach
// the receiving client when the encoder would refuse to send them.
func proposedOpening(raw []byte) []byte {
	return append([]byte{0x83, 2}, raw[1:]...)
}

func TestDijkstraPacketContinuationAcrossFork(t *testing.T) {
	start := snapshotStart()
	before := snapshotBlock(t, start, []cbor.RawMessage{snapshotLaneTx(t, 0, nil, 1)})
	issued, err := advanceSnapshot(t, start, before)
	require.NoError(t, err)
	require.Len(t, issued.Lanes, 1)
	for name, lane := range issued.Lanes {
		tx := snapshotLaneTx(t, 1, &lane, 1)
		next := func(valid bool) []byte {
			entry := []any{tx, map[uint64]any{}, nil, valid}
			return dijkstraFixture(t, issued, []any{[]any{entry}, nil, nil})
		}
		after := next(true)
		advance := func(b *TransactionBlock) (PacketStateSnapshot, error) {
			return AdvancePacketStateSnapshotFromBlock(issued, b,
				bytes.Repeat([]byte{0x11}, 28), bytes.Repeat([]byte{0x22}, 28), []byte("ibc_host_state"))
		}
		separate, err := advance(openedSnapshotBlock(t, after))
		require.NoError(t, err)
		together, err := advanceSnapshot(t, start, before, after)
		require.NoError(t, err)
		require.Equal(t, separate, together)
		require.Equal(t, uint64(1), together.Lanes[name].State.Version)
		require.Equal(t, bytes.Repeat([]byte{1}, 32), together.Lanes[name].State.Root)
		invalid := next(false)
		opened := openedSnapshotBlock(t, invalid)
		skipped, err := advance(opened)
		require.NoError(t, err)
		require.Equal(t, lane.TxHash, skipped.Lanes[name].TxHash)
		_, err = opened.HostStateTxBody(together.Lanes[name].TxHash)
		require.ErrorContains(t, err, "phase-2 invalid")
	}
}

func TestDijkstraPoolRetirement(t *testing.T) {
	signer := ed25519.NewKeyFromSeed(make([]byte, 32))
	key := signer.Public().(ed25519.PublicKey)
	pool := ledger.IssuerVkey(key).Hash()
	body, err := cbor.Marshal(map[uint64]any{
		0: []any{}, 1: []any{}, 2: uint64(0), 4: []any{[]any{4, pool.Bytes(), 9}},
	})
	require.NoError(t, err)
	hash := blake2b.Sum256(body)
	signature := ed25519.Sign(signer, hash[:])
	decode := func(valid bool) (*TransactionBlock, error) {
		witness := map[uint64]any{0: cbor.Tag{Number: 258, Content: []any{[]any{[]byte(key), signature}}}}
		tx := []any{cbor.RawMessage(body), witness, nil, valid}
		raw := dijkstraFixture(t, snapshotStart(), []any{[]any{tx}, nil, nil})
		return DecodeBlockOpening(proposedOpening(raw))
	}
	block, err := decode(true)
	require.NoError(t, err)
	events := block.PoolCertificates()
	require.Len(t, events, 1)
	require.True(t, events[0].Retirement)
	require.Equal(t, pool.Bech32("pool"), events[0].PoolID)
	signature[0] ^= 1
	_, err = decode(true)
	require.ErrorContains(t, err, "signature")
	block, err = decode(false)
	require.NoError(t, err)
	require.Empty(t, block.PoolCertificates())
}

func TestDijkstraHostStateContinuation(t *testing.T) {
	start := snapshotStart()
	policy := bytes.Repeat([]byte{0x22}, 28)
	name := []byte("ibc_host_state")
	root := bytes.Repeat([]byte{0x54}, 32)
	datum, err := cbor.Marshal(HostStateDatum{
		State:     HostState{IbcStateRoot: root, BoundPort: []uint64{}},
		NftPolicy: policy, Deployer: policy, Shutdown: cbor.RawMessage{0x80},
	})
	require.NoError(t, err)
	output := map[uint64]any{
		0: append([]byte{0x70}, policy...),
		1: []any{uint64(5000000), map[cbor.ByteString]any{cbor.ByteString(policy): map[cbor.ByteString]int{cbor.ByteString(name): 1}}},
		2: []any{uint64(1), cbor.Tag{Number: 24, Content: datum}},
	}
	parent, err := hex.DecodeString(start.HostTxHash)
	require.NoError(t, err)
	// Field 24 is a Dijkstra required top-level guard.
	guard, err := cbor.Marshal([]any{0, policy})
	require.NoError(t, err)
	guards := append([]byte{0xa1}, guard...)
	body := map[uint64]any{
		0: []any{[]any{parent, start.HostOutputIndex}}, 1: []any{output}, 2: 1,
		24: cbor.RawMessage(append(guards, 0xf6)),
	}
	entry := []any{body, map[uint64]any{}, nil, true}
	raw := dijkstraFixture(t, start, []any{[]any{entry}, nil, nil})
	opened := openedSnapshotBlock(t, raw)
	next, err := AdvancePacketStateSnapshotFromBlock(start, opened, bytes.Repeat([]byte{0x11}, 28), policy, name)
	require.NoError(t, err)
	require.Equal(t, root, next.HostRoot)
	rawBody, err := opened.HostStateTxBody(next.HostTxHash)
	require.NoError(t, err)
	got, err := ExtractIbcStateRootFromTransactionBody(rawBody, next.HostTxHash, 0, policy, name)
	require.NoError(t, err)
	require.Equal(t, root, got)
}

func TestDijkstraRejectsUnsupportedBodies(t *testing.T) {
	sub := []any{map[uint64]any{0: []any{}, 1: []any{}}, map[uint64]any{}, nil}
	body := map[uint64]any{0: []any{}, 1: []any{}, 2: 1, 23: []any{sub}}
	entry := []any{body, map[uint64]any{}, nil, true}
	short := []any{map[uint64]any{}, map[uint64]any{}, nil, true}
	for _, tc := range []struct {
		name   string
		fields []any
		reason string
	}{
		{"Leios", []any{[]any{}, []byte{1}, nil}, "unsupported Dijkstra block certificate"},
		{"Peras", []any{[]any{}, nil, []byte{1}}, "unsupported Dijkstra block certificate"},
		{"sub-transaction", []any{[]any{entry}, nil, nil}, "unsupported Dijkstra sub-transactions"},
		{"short transaction", []any{[]any{short}, nil, nil}, "shorter than its required fields"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := dijkstraFixture(t, snapshotStart(), tc.fields)
			env, err := DecodeBlockEnvelope(raw)
			require.NoError(t, err)
			require.NoError(t, env.VerifyBodyCommitment())
			_, err = DecodeLedgerBlock(raw)
			require.ErrorContains(t, err, tc.reason)
			_, err = DecodeBlockOpening(proposedOpening(raw))
			require.ErrorContains(t, err, tc.reason)
		})
	}
}

func TestDijkstraAuthenticatesExactBodyEncoding(t *testing.T) {
	raw := dijkstraFixture(t, snapshotStart(), []any{[]any{}, nil, nil})
	wire, err := EncodeBlockOpening(raw)
	require.NoError(t, err)
	require.Equal(t, proposedOpening(raw), wire)
	compareOpening(t, raw, wire)
	for _, malformed := range [][]byte{raw, append([]byte{0x83, 1}, wire[2:]...), append(bytes.Clone(wire), 0), wire[:len(wire)-1]} {
		_, err := DecodeBlockOpening(malformed)
		require.Error(t, err)
	}
	var fields []cbor.RawMessage
	require.NoError(t, cbor.Unmarshal(raw, &fields))
	// The same empty transaction list, encoded with an indefinite length.
	fields[1] = cbor.RawMessage{0x83, 0x9f, 0xff, 0xf6, 0xf6}
	altered, err := cbor.Marshal(fields)
	require.NoError(t, err)
	env, err := DecodeBlockEnvelope(altered)
	require.NoError(t, err)
	require.ErrorContains(t, env.VerifyBodyCommitment(), "body does not match")
	_, err = DecodeLedgerBlock(altered)
	require.Error(t, err)
	_, err = DecodeBlockOpening(proposedOpening(altered))
	require.ErrorContains(t, err, "commitment mismatch")
	// Rewrap the same body with a different array length encoding. Even
	// with its new digest the declared size still needs to match.
	header := fixtureHeader()
	hash := blake2b.Sum256(fields[1])
	header.Body.BlockBodyHash = ledger.NewBlake2b256(hash[:])
	header.Body.BlockBodySize = 4
	fields[0], err = ledgercbor.Encode(header)
	require.NoError(t, err)
	wrongSize, err := cbor.Marshal(fields)
	require.NoError(t, err)
	_, err = DecodeBlockOpening(proposedOpening(wrongSize))
	require.ErrorContains(t, err, "size does not match")
	_, err = DecodeLedgerBlock(wrongSize)
	require.ErrorContains(t, err, "size does not match")
	for _, malformed := range [][]byte{
		{0x82, 0xf6, 0xf6}, {0x82, 0xf6, 0x80}, append(raw, 0),
	} {
		_, err := DecodeBlockEnvelope(malformed)
		require.Error(t, err)
		_, err = DecodeLedgerBlock(malformed)
		require.Error(t, err)
	}
}
