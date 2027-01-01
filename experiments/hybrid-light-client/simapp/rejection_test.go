package simapp

import (
	"bytes"
	"testing"

	store "cosmossdk.io/store/types"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	ibcerrors "github.com/cosmos/ibc-go/v10/modules/core/errors"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
)

func clientContents(kv store.KVStore) map[string][]byte {
	contents := map[string][]byte{}
	it := kv.Iterator(nil, nil)
	defer it.Close()
	for ; it.Valid(); it.Next() {
		contents[string(it.Key())] = bytes.Clone(it.Value())
	}
	return contents
}

func rejectUpdate(t *testing.T, a *app, id string, msg []byte, reason string) {
	t.Helper()
	before := clientContents(a.clients.ClientStore(a.ctx, id))
	ctx, _ := a.trial()
	err := a.clients.UpdateClient(ctx, id, &wt.ClientMessage{Data: msg})
	require.ErrorContains(t, err, reason)
	// Check the transaction cache before it is discarded as well.
	require.Equal(t, before, clientContents(a.clients.ClientStore(ctx, id)))
	require.Equal(t, before, clientContents(a.clients.ClientStore(a.ctx, id)))
}

func TestRejectedHistoryPreservesCandidate(t *testing.T) {
	a := newApp(t)
	f := signedChain(t)
	id := a.create(t, a.store(t, "v2"), 100, f.initial, make([]byte, 32))
	f.install(t, a, id)
	h := f.history(t, nil, 12, 1)
	require.NoError(t, a.update(id, stage(t, h.blocks[0])))
	// Replay a valid prefix before each bad block. Keep the staged chain
	// available for a subsequent correct extension.
	b := h.blocks
	alter := func(raw []byte, i int, v any) []byte {
		var fields []cbor.RawMessage
		require.NoError(t, cbor.Unmarshal(raw, &fields))
		fields[i] = marshal(t, v)
		return marshal(t, fields)
	}
	opening, err := core.EncodeBlockOpening(b[1])
	require.NoError(t, err)
	other := f.history(t, map[uint64]any{0: []any{}, 1: []any{}, 2: 0}, 12, 1)
	badSig := bytes.Clone(h.headers[1])
	badSig[len(badSig)-1] ^= 1
	for _, tc := range []struct {
		name, reason string
		blocks       [][]byte
	}{
		{"omitted block", "unexpected height or slot", [][]byte{b[0], b[2]}},
		{"duplicate block", "unexpected height or slot", [][]byte{b[0], b[0]}},
		{"reordered blocks", "unexpected height or slot", [][]byte{b[0], b[2], b[1]}},
		{"different signed parent", "wrong parent", [][]byte{b[0], other.blocks[1]}},
		{"changed body", "body commitment mismatch", [][]byte{b[0], alter(b[1], 1, []any{map[int]int{2: 1}})}},
		{"changed metadata digest", "body commitment mismatch", [][]byte{b[0], alter(opening, 4, make([]byte, 32))}},
		{"changed KES signature", "native verification rejected", [][]byte{b[0], alter(b[1], 0, cbor.RawMessage(badSig))}},
	} {
		t.Run(tc.name, func(t *testing.T) { rejectUpdate(t, a, id, stage(t, tc.blocks...), tc.reason) })
	}
	require.NoError(t, a.update(id, encode(t, obj{"extend": obj{"candidate": hash(h.headers[0]), "blocks": [][]byte{opening}}})))
	require.NoError(t, a.update(id, encode(t, obj{"settle": obj{"candidate": hash(h.headers[1]), "headers": h.headers[2:26]}})))
	require.Equal(t, ct.NewHeight(0, 102), a.client(t, id).LatestHeight)
}

func TestRecoveryRequiresAuthority(t *testing.T) {
	vector := loadStake(t, 661)
	h := newHost(t, sharedFixture(t, 12, "", &vector), secp256k1.GenPrivKey(), true)
	ctx := h.context()
	kv := h.IBCKeeper.ClientKeeper.ClientStore(ctx, h.id)
	before := clientContents(kv)
	_, err := h.IBCKeeper.RecoverClient(ctx, &ct.MsgRecoverClient{
		SubjectClientId: h.id, SubstituteClientId: "08-wasm-99", Signer: h.address.String(),
	})
	require.ErrorIs(t, err, ibcerrors.ErrUnauthorized)
	require.Equal(t, before, clientContents(kv))
	require.Equal(t, exported.Active, h.route.Status(ctx, h.id))
}
