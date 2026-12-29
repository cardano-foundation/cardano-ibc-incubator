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
	cdc := a.clients.Codec()
	client := &wt.ClientState{Data: initial, Checksum: checksum, LatestHeight: ct.NewHeight(0, height)}
	consensus := &wt.ConsensusState{Data: root}
	id, err := a.clients.CreateClient(a.ctx, wt.Wasm, cdc.MustMarshal(client), cdc.MustMarshal(consensus))
	require.NoError(t, err)
	a.checkConsensus(t, id, height, root)
	return id
}

func (a *app) checkConsensus(t *testing.T, id string, height uint64, expected []byte) {
	t.Helper()
	cs, found := a.clients.GetClientConsensusState(a.ctx, id, ct.NewHeight(0, height))
	require.True(t, found)
	require.Equal(t, expected, cs.(*wt.ConsensusState).Data)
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
	require.ErrorContains(t, a.update(id, badParent), "wrong parent")
	require.Zero(t, a.stats.Queries)
	badBody := bytes.Clone(b.first)
	badBody[len(badBody)-1] = 0x81 // incomplete CBOR array
	require.Error(t, a.update(id, badBody))
	require.Zero(t, a.stats.Queries)
	badKES := bytes.Clone(b.first)
	badKES[len(badKES)-20] ^= 1
	require.ErrorContains(t, a.update(id, badKES), "native verification rejected")
	require.Equal(t, 1, a.stats.Queries)
	require.Error(t, b.start.native(a.ctx, badKES))
	require.NoError(t, a.update(id, b.first))
	require.Equal(t, 1, a.stats.Queries)
	require.Error(t, a.update(id, b.first))
	before := a.client(t, id)
	require.Equal(t, ct.NewHeight(0, 4), before.LatestHeight)
	require.ErrorContains(t, a.update(id, b.opening), "unsupported block format")
	v2 := a.store(t, "v2")
	require.NotEqual(t, v1, v2)
	migrate := func(signer string, checksum []byte) error {
		msg := wt.NewMsgMigrateContract(signer, id, checksum, []byte("{}"))
		require.NoError(t, msg.ValidateBasic())
		ctx, commit := a.trial()
		_, err := a.keeper.MigrateContract(ctx, msg)
		if err == nil {
			commit()
		}
		return err
	}
	require.ErrorContains(t, migrate(otherSigner(), v2), "unauthorized")
	require.Error(t, migrate(a.authority, make([]byte, 32)))
	require.Equal(t, before, a.client(t, id))
	require.ErrorContains(t, a.update(id, b.opening), "unsupported block format")
	require.NoError(t, migrate(a.authority, v2))
	after := a.client(t, id)
	require.Equal(t, v2, after.Checksum)
	require.Equal(t, before.Data, after.Data)
	require.Equal(t, before.LatestHeight, after.LatestHeight)
	require.Error(t, migrate(a.authority, v1))
	require.Equal(t, after, a.client(t, id))
	badDigest := bytes.Clone(b.opening)
	badDigest[len(badDigest)-2] ^= 1
	require.ErrorContains(t, a.update(id, badDigest), "body commitment mismatch")
	require.NoError(t, a.update(id, b.opening))
	require.Equal(t, 1, a.stats.Queries)
	a.checkConsensus(t, id, 4, b.firstHash)
	a.checkConsensus(t, id, 5, b.secondHash)
	require.Equal(t, ct.NewHeight(0, 5), a.client(t, id).LatestHeight)
}

func TestStakeCertificate(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v1")
	for _, epoch := range []int{661, 671} {
		s := loadStake(t, epoch)
		id := a.create(t, code, s.anchor.Epoch, s.initial, []byte(s.anchor.ProtocolParametersHash))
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
			err := a.update(id, encode(t, bad))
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
			err := a.clients.UpdateClient(ctx, id, &wt.ClientMessage{Data: s.projected})
			require.Error(t, err)
		}()
		require.Equal(t, 1, a.stats.Queries)
		require.GreaterOrEqual(t, a.stats.QueryGas, uint64(900_000))
		require.Equal(t, before, a.client(t, id))
		require.NoError(t, a.update(id, s.projected))
		require.Equal(t, 1, a.stats.Queries)
		a.checkConsensus(t, id, s.next.Epoch, s.root)
		after := a.client(t, id)
		require.JSONEq(t, string(anchorState(t, s.next)), string(after.Data))
		require.ErrorContains(t, a.update(id, s.projected), "wrong epoch")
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
				require.NoError(t, a.update(id, msg))
				require.Equal(t, 1, a.stats.Queries)
				a.checkConsensus(t, id, s.start.Height+1, s.hash)
			}
			// Isolate the VRF check without changing signed bytes.
			bad := s.start
			bad.Nonce = make([]byte, 32)
			id := a.create(t, code, bad.Height, bad.initial(t), bad.Hash)
			require.Error(t, bad.native(a.ctx, s.raw))
			require.ErrorContains(t, a.update(id, s.raw), "native verification rejected")
		})
	}
}
