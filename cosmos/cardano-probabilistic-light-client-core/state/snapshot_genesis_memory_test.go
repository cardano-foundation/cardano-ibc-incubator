package state

import (
	"crypto/sha256"
	"os"
	"path/filepath"
	"testing"

	"cosmossdk.io/log"
	"cosmossdk.io/store"
	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/metrics"
	storetypes "cosmossdk.io/store/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

// Run the three phases in separate processes so fixture preparation is excluded
// from the export and restore peak RSS measurements.
func TestSnapshotGenesisMemory(t *testing.T) {
	phase := os.Getenv("SNAPSHOT_GENESIS_PHASE")
	if phase == "" {
		t.Skip("set SNAPSHOT_GENESIS_PHASE and SNAPSHOT_GENESIS_DIR to measure genesis memory")
	}
	dir := os.Getenv("SNAPSHOT_GENESIS_DIR")
	require.NotEmpty(t, dir)
	file := filepath.Join(dir, "genesis.json")
	dbDir := dir
	if phase == "restore" {
		dbDir = t.TempDir()
	}
	db, err := dbm.NewGoLevelDB("snapshot", dbDir, nil)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	ms := store.NewCommitMultiStore(db, log.NewNopLogger(), metrics.NewNoOpMetrics())
	key := storetypes.NewKVStoreKey(ModuleName)
	ms.MountStoreWithDB(key, storetypes.StoreTypeIAVL, nil)
	require.NoError(t, ms.LoadLatestVersion())
	shared := ms.GetKVStore(key)

	switch phase {
	case "prepare":
		require.Zero(t, ms.LastCommitID().Version, "use an empty directory for fixture preparation")
		for _, pools := range []int{2661, 3000} {
			client, consensus := compactTrustedFixture(t, pools)
			compact, initial, steps, err := buildTrustedBootstrap(t, dbadapter.Store{DB: dbm.NewMemDB()}, client, consensus)
			require.NoError(t, err)
			ctx := bootstrapContext(consensus, shared)
			private := dbadapter.Store{DB: dbm.NewMemDB()}
			cdc := jsonTestCodec{}
			require.NoError(t, compact.Initialize(ctx, cdc, private, initial))
			pending, found := GetClientState(private, cdc)
			require.True(t, found)
			if pools == 3000 {
				steps = steps[:len(steps)/2]
			}
			for _, step := range steps {
				runObservationStep(t, ctx, cdc, private, pending, step)
			}
			require.Equal(t, pools == 3000, pending.BootstrapPending)
			ms.Commit()
		}
		raw, err := ExportSnapshotGenesis(shared)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(file, raw, 0600))
		digest := sha256.Sum256(raw)
		require.NoError(t, os.WriteFile(file+".sha256", digest[:], 0600))
	case "export":
		raw, err := ExportSnapshotGenesis(shared)
		require.NoError(t, err)
		want, err := os.ReadFile(file + ".sha256")
		require.NoError(t, err)
		digest := sha256.Sum256(raw)
		require.Equal(t, want, digest[:])
	case "restore":
		raw, err := os.ReadFile(file)
		require.NoError(t, err)
		require.NoError(t, ImportSnapshotGenesis(shared, raw))
	default:
		t.Fatalf("unknown measurement phase %q", phase)
	}
}
