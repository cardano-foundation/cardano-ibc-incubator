package simapp

import (
	"bytes"
	"encoding/json"
	"testing"

	"cosmossdk.io/store/types"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/golang/snappy"
	"github.com/stretchr/testify/require"
)

func otherSigner() string { return sdk.AccAddress(bytes.Repeat([]byte{2}, 20)).String() }

func (a *app) store(t *testing.T, version string) []byte {
	t.Helper()
	code := read(t, "../contract/target/"+version+".wasm")
	_, err := a.keeper.StoreCode(a.ctx, wt.NewMsgStoreCode(otherSigner(), code))
	require.ErrorContains(t, err, "unauthorized")
	msg := wt.NewMsgStoreCode(a.authority, code)
	require.NoError(t, msg.ValidateBasic())
	reply, err := a.keeper.StoreCode(a.ctx, msg)
	require.NoError(t, err)
	return reply.Checksum
}

func (a *app) create(t *testing.T, checksum []byte, height uint64, initial, root []byte) string {
	t.Helper()
	id, err := a.createClient(t, a.ctx, checksum, height, initial, root)
	require.NoError(t, err)
	a.checkConsensus(t, id, height, root)
	return id
}

func (a *app) createClient(t *testing.T, ctx sdk.Context, checksum []byte, height uint64, initial, root []byte) (string, error) {
	t.Helper()
	cdc := a.clients.Codec()
	client := &wt.ClientState{Data: initial, Checksum: checksum, LatestHeight: ct.NewHeight(0, height)}
	consensus := &wt.ConsensusState{Data: encode(t, obj{"host": []any{make([]byte, 32), 0}, "root": root, "lanes": []any{}})}
	return a.clients.CreateClient(ctx, wt.Wasm, cdc.MustMarshal(client), cdc.MustMarshal(consensus))
}

func (a *app) checkConsensus(t *testing.T, id string, height uint64, expected []byte) {
	t.Helper()
	cs, found := a.clients.GetClientConsensusState(a.ctx, id, ct.NewHeight(0, height))
	require.True(t, found)
	var record struct{ Root []byte }
	require.NoError(t, json.Unmarshal(cs.(*wt.ConsensusState).Data, &record))
	require.Equal(t, expected, record.Root)
}

func (a *app) client(t *testing.T, id string) *wt.ClientState {
	t.Helper()
	cs, err := a.keeper.GetWasmClientState(a.ctx, id)
	require.NoError(t, err)
	return cs
}

// As in BaseApp, commit all writes together on success. Each trial starts
// with the same pre-update state and an independent gas meter.
func (a *app) trial() (sdk.Context, func()) {
	a.stats = counters{}
	ctx, commit := a.ctx.CacheContext()
	return ctx.WithGasMeter(types.NewGasMeter(state.MaxVerificationWorkGas)), commit
}

func (a *app) update(id string, data []byte) error {
	ctx, commit := a.trial()
	if err := a.clients.UpdateClient(ctx, id, &wt.ClientMessage{Data: data}); err != nil {
		return err
	}
	commit()
	return nil
}

func (a *app) migrate(t *testing.T, id string, signer string, checksum []byte) error {
	msg := wt.NewMsgMigrateContract(signer, id, checksum, []byte("{}"))
	require.NoError(t, msg.ValidateBasic())
	ctx, commit := a.trial()
	_, err := a.keeper.MigrateContract(ctx, msg)
	if err == nil {
		commit()
	}
	return err
}

func (a *app) checkCandidate(t *testing.T, id string, hash []byte) {
	t.Helper()
	// A matching pending hash reaches the depth check. A stale or incorrect
	// hash fails before this point. Neither case can publish a consensus state.
	msg := encode(t, obj{"settle": obj{"candidate": hash, "headers": [][]byte{}}})
	require.ErrorContains(t, a.update(id, msg), "insufficient or excessive settlement depth")
}

func TestMigration(t *testing.T) {
	a := newApp(t)
	b := loadBlocks(t)
	v1 := a.store(t, "v1")
	id := a.create(t, v1, 3, b.start.initial(t), b.start.Hash)
	require.NoError(t, b.start.native(a.ctx, b.first))
	next := b.start
	next.Height, next.Slot, next.Hash = 4, 9, b.firstHash
	require.NoError(t, next.native(a.ctx, b.second))
	badParent := bytes.Replace(b.first, b.start.Hash, make([]byte, 32), 1)
	require.ErrorContains(t, a.update(id, stage(t, badParent)), "wrong parent")
	require.Zero(t, a.stats.Queries)
	badBody := bytes.Clone(b.first)
	badBody[len(badBody)-1] = 0x81 // incomplete CBOR array
	require.Error(t, a.update(id, stage(t, badBody)))
	require.Equal(t, 1, a.stats.Queries)
	badKES := bytes.Clone(b.first)
	badKES[len(badKES)-20] ^= 1
	require.ErrorContains(t, a.update(id, stage(t, badKES)), "native verification rejected")
	require.Equal(t, 1, a.stats.Queries)
	require.Error(t, b.start.native(a.ctx, badKES))
	require.NoError(t, a.update(id, stage(t, b.first)))
	require.Equal(t, 1, a.stats.Queries)
	require.Error(t, a.update(id, stage(t, b.second)))
	extend := func(block []byte) []byte {
		return encode(t, obj{"extend": obj{"candidate": b.firstHash, "blocks": [][]byte{block}}})
	}
	before := a.client(t, id)
	require.Equal(t, ct.NewHeight(0, 3), before.LatestHeight)
	require.ErrorContains(t, a.update(id, extend(b.opening)), "unsupported block format")
	v2 := a.store(t, "v2")
	require.NotEqual(t, v1, v2)
	require.ErrorContains(t, a.migrate(t, id, otherSigner(), v2), "unauthorized")
	require.Error(t, a.migrate(t, id, a.authority, make([]byte, 32)))
	require.Equal(t, before, a.client(t, id))
	require.ErrorContains(t, a.update(id, extend(b.opening)), "unsupported block format")
	require.NoError(t, a.migrate(t, id, a.authority, v2))
	after := a.client(t, id)
	require.Equal(t, v2, after.Checksum)
	require.Equal(t, before.Data, after.Data)
	require.Equal(t, before.LatestHeight, after.LatestHeight)
	require.Error(t, a.migrate(t, id, a.authority, v1))
	require.Equal(t, after, a.client(t, id))
	badDigest := bytes.Clone(b.opening)
	badDigest[len(badDigest)-2] ^= 1
	require.ErrorContains(t, a.update(id, extend(badDigest)), "body commitment mismatch")
	require.NoError(t, a.update(id, extend(b.opening)))
	require.Equal(t, 1, a.stats.Queries)
	require.Error(t, a.update(id, extend(b.opening)))
	a.checkCandidate(t, id, b.secondHash)
	a.checkConsensus(t, id, 3, b.start.Hash)
	require.Equal(t, ct.NewHeight(0, 3), a.client(t, id).LatestHeight)
}

func TestStakeCertificate(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v1")
	for _, epoch := range []int{661, 671} {
		s := loadStake(t, epoch)
		id := a.create(t, code, s.anchor.Epoch, s.initial, unhex(t, s.anchor.ProtocolParametersHash))
		before := a.client(t, id)
		for _, key := range []string{"cardano_stake_distribution_merkle_root", "multi_signature", "current_epoch", "phi", "unexpected_part", "oversize", "expansion"} {
			var bad map[string]any
			require.NoError(t, json.Unmarshal(s.projected, &bad))
			switch key {
			case "oversize":
				bad["multi_signature"] = make([]byte, 47251)
			case "expansion":
				bad["multi_signature"] = snappy.Encode(nil, make([]byte, 96*1024+1))
			case "phi":
				bad[key] = 1
			case "current_epoch":
				bad[key] = "662"
			case "multi_signature":
				bad[key] = []byte{0}
			case "unexpected_part":
				bad[key] = "unused"
			default:
				bad[key] = string(bytes.Repeat([]byte("0"), 64))
			}
			err := a.update(id, certMsg(t, encode(t, bad)))
			require.Error(t, err, key)
			if key == "oversize" {
				require.ErrorContains(t, err, "oversize STM query")
			}

			if key == "expansion" || key == "multi_signature" || key == "cardano_stake_distribution_merkle_root" {
				require.Equal(t, 1, a.stats.Queries, key, err)
			} else {
				require.Zero(t, a.stats.Queries)
			}
			require.Equal(t, before, a.client(t, id))
		}
		// Run out of gas inside the host check. The SDK can surface a VM
		// error or an out-of-gas panic, neither may produce a new checkpoint.
		ctx, _ := a.trial()
		ctx = ctx.WithGasMeter(types.NewGasMeter(1_000_000))
		func() {
			defer func() {
				if r := recover(); r != nil {
					require.IsType(t, types.ErrorOutOfGas{}, r)
				}
			}()
			err := a.clients.UpdateClient(ctx, id, &wt.ClientMessage{Data: certMsg(t, s.projected)})
			require.Error(t, err)
		}()
		require.Equal(t, 1, a.stats.Queries)
		require.GreaterOrEqual(t, a.stats.QueryGas, uint64(900_000))
		require.Equal(t, before, a.client(t, id))
		require.NoError(t, a.update(id, certMsg(t, s.projected)))
		require.Equal(t, 1, a.stats.Queries)
		a.checkConsensus(t, id, s.anchor.Epoch, unhex(t, s.anchor.ProtocolParametersHash))
		after := a.client(t, id)
		var updated map[string]json.RawMessage
		require.NoError(t, json.Unmarshal(after.Data, &updated))
		require.JSONEq(t, string(encode(t, anchorState(s.next))), string(updated["anchor"]))
		require.JSONEq(t, string(encode(t, s.root)), string(updated["next_root"]))
		require.Equal(t, before.LatestHeight, after.LatestHeight)
		require.ErrorContains(t, a.update(id, certMsg(t, s.projected)), "wrong epoch")
	}
}

func TestBlockVectors(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	for _, s := range samples(t) {
		t.Run(s.name, func(t *testing.T) {
			require.NoError(t, s.start.native(a.ctx, s.raw))
			opening, err := core.EncodeBlockOpening(s.raw)
			require.NoError(t, err)
			for _, msg := range [][]byte{s.raw, opening} {
				id := a.create(t, code, s.start.Height, s.start.initial(t), s.start.Hash)
				require.NoError(t, a.update(id, stage(t, msg)))
				require.Equal(t, 1, a.stats.Queries)
				a.checkCandidate(t, id, s.hash)
				require.Equal(t, ct.NewHeight(0, s.start.Height), a.client(t, id).LatestHeight)
			}
			// Isolate the VRF check without changing signed bytes.
			bad := s.start
			bad.Nonce = make([]byte, 32)
			id := a.create(t, code, bad.Height, bad.initial(t), bad.Hash)
			require.Error(t, bad.native(a.ctx, s.raw))
			require.ErrorContains(t, a.update(id, stage(t, s.raw)), "native verification rejected")
		})
	}
}

// The first five headers are still in epoch 7. Activation during the
// descendant window must apply to the right signed header, not the whole batch.
func TestForkWindow(t *testing.T) {
	a := newApp(t)
	old := a.store(t, "v2")
	next := a.store(t, "arbitrary-era")
	f := signedChain(t)
	id := a.create(t, old, 100, f.initial, make([]byte, 32))
	f.install(t, a, id)
	prior := f.history(t, nil, 12, 0)
	f.arbitraryEra = true
	fork := f.history(t, nil, 12, 0)
	require.Equal(t, prior.headers[:5], fork.headers[:5])
	require.NotEqual(t, prior.headers[5], fork.headers[5])
	require.NoError(t, a.update(id, stage(t, prior.blocks[0])))
	migrate := func(epoch int) error {
		msg := wt.NewMsgMigrateContract(a.authority, id, next, encode(t, obj{"activation_epoch": epoch}))
		ctx, commit := a.trial()
		_, err := a.keeper.MigrateContract(ctx, msg)
		if err == nil {
			commit()
		}
		return err
	}
	require.ErrorContains(t, migrate(7), "fork already settled")
	require.Equal(t, old, a.client(t, id).Checksum)
	a.checkCandidate(t, id, hash(prior.headers[0]))
	require.NoError(t, migrate(8))
	require.Equal(t, next, a.client(t, id).Checksum)
	require.Nil(t, a.clients.ClientStore(a.ctx, id).Get([]byte("pending/0")))
	rejectUpdate(t, a, id, prior.observe(t, 0, 1), "expected ArbitraryEra header")
	require.NoError(t, a.update(id, fork.observe(t, 0, 1)))
	require.Equal(t, ct.NewHeight(0, 101), a.client(t, id).LatestHeight)
}
