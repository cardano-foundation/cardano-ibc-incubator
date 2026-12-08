package state

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"testing"

	"cosmossdk.io/log"
	sdkstore "cosmossdk.io/store"
	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/metrics"
	"cosmossdk.io/store/prefix"
	storetypes "cosmossdk.io/store/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

func TestRestoreSnapshotGenesisChecksClientReferences(t *testing.T) {
	newStore := func() storetypes.KVStore { return dbadapter.Store{DB: dbm.NewMemDB()} }
	source, ibc := newStore(), newStore()
	client, initial := compactTrustedFixture(t, 256)
	ctx := bootstrapContext(initial, source)
	cdc := jsonTestCodec{}
	now := ctx.BlockTime()
	empty := []byte(`{"objects":[]}`)
	require.Error(t, RestoreSnapshotGenesis(newStore(), ibc, empty, cdc, now))
	ibc.Set([]byte("nextClientSequence"), binary.BigEndian.AppendUint64(nil, 0))
	require.NoError(t, RestoreSnapshotGenesis(newStore(), ibc, empty, cdc, now))
	private := prefix.NewStore(ibc, []byte("clients/"+ModuleName+"-0/"))
	ibc.Set([]byte("nextClientSequence"), binary.BigEndian.AppendUint64(nil, 1))
	thin, consensus, err := initializeTrusted(t, ctx, cdc, private, client, initial)
	require.NoError(t, err)
	cp, _, err := currentVerificationCheckpoint(ctx, thin)
	require.NoError(t, err)
	packetKey := []byte("commitments/ports/transfer/channels/channel-0/sequences/1")
	wantPacket, err := thin.PacketRoot(ctx, consensus, thin.LatestHeight.RevisionHeight, packetKey)
	require.NoError(t, err)
	raw, err := ExportSnapshotGenesis(source)
	require.NoError(t, err)

	require.Equal(t, Unknown, thin.Status(bootstrapContext(initial, newStore()), private, cdc))
	require.NoError(t, ValidateSnapshotGenesis(empty))
	require.Error(t, RestoreSnapshotGenesis(newStore(), ibc, empty, cdc, now))
	for _, key := range [][]byte{
		checkpointKey(cp.Scope, [32]byte(thin.CheckpointReference)),
		packetObjectKey(cp.Scope, cp.PacketReference),
		NewSnapshotMap(source, cp.Scope, snapshotStake).key(cp.Stake.Root.Hash),
	} {
		var incomplete snapshotGenesis
		require.NoError(t, json.Unmarshal(raw, &incomplete))
		for i, record := range incomplete.Objects {
			if bytes.Equal(record.Key, key) {
				incomplete.Objects = append(incomplete.Objects[:i], incomplete.Objects[i+1:]...)
				break
			}
		}
		partial, err := json.Marshal(incomplete)
		require.NoError(t, err)
		dest := newStore()
		require.Error(t, RestoreSnapshotGenesis(dest, ibc, partial, cdc, now))
		actual, err := ExportSnapshotGenesis(dest)
		require.NoError(t, err)
		require.Equal(t, empty, actual)
	}

	dir := t.TempDir()
	sharedKey := storetypes.NewKVStoreKey(ModuleName)
	open := func() (dbm.DB, storetypes.CommitMultiStore) {
		disk, err := dbm.NewGoLevelDB("snapshot", dir, nil)
		require.NoError(t, err)
		stores := sdkstore.NewCommitMultiStore(disk, log.NewNopLogger(), metrics.NewNoOpMetrics())
		stores.MountStoreWithDB(sharedKey, storetypes.StoreTypeIAVL, nil)
		require.NoError(t, stores.LoadLatestVersion())
		return disk, stores
	}
	disk, stores := open()
	require.NoError(t, RestoreSnapshotGenesis(stores.GetKVStore(sharedKey), ibc, raw, cdc, now))
	stores.Commit()
	require.NoError(t, disk.Close())
	disk, stores = open()
	t.Cleanup(func() { require.NoError(t, disk.Close()) })
	restored := stores.GetKVStore(sharedKey)
	actual, err := ExportSnapshotGenesis(restored)
	require.NoError(t, err)
	require.Equal(t, raw, actual)
	after := bootstrapContext(initial, restored)
	require.Equal(t, Active, thin.Status(after, private, cdc))
	gotCheckpoint, _, err := currentVerificationCheckpoint(after, thin)
	require.NoError(t, err)
	require.Equal(t, cp, gotCheckpoint)
	gotPacket, err := thin.PacketRoot(after, consensus, thin.LatestHeight.RevisionHeight, packetKey)
	require.NoError(t, err)
	require.Equal(t, wantPacket, gotPacket)
}
