package state

import (
	"encoding/json"
	"testing"

	"cosmossdk.io/store/dbadapter"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

func TestSnapshotGenesisKeepsCompactWireFormat(t *testing.T) {
	store := dbadapter.Store{DB: dbm.NewMemDB()}
	raw, err := ExportSnapshotGenesis(store)
	require.NoError(t, err)
	require.Equal(t, `{"objects":[]}`, string(raw))

	first := snapshotGenesisObject{Key: []byte("snapshots/v2/a"), Value: []byte{0, 128, 255}}
	last := snapshotGenesisObject{Key: []byte("snapshots/v2/z"), Value: []byte("last")}
	// Historical imports can list records in any order. Exports use store order.
	input, err := json.Marshal(snapshotGenesis{Objects: []snapshotGenesisObject{last, first}})
	require.NoError(t, err)
	require.NoError(t, ImportSnapshotGenesis(store, input))

	expected, err := json.Marshal(snapshotGenesis{Objects: []snapshotGenesisObject{first, last}})
	require.NoError(t, err)
	raw, err = ExportSnapshotGenesis(store)
	require.NoError(t, err)
	require.Equal(t, expected, raw)
}

func TestSnapshotGenesisRejectsEntireInvalidImport(t *testing.T) {
	store := dbadapter.Store{DB: dbm.NewMemDB()}
	valid := snapshotGenesisObject{Key: []byte("snapshots/v2/a"), Value: []byte("new")}
	store.Set(valid.Key, []byte("old"))
	for _, bad := range []snapshotGenesisObject{valid, {Key: []byte("bad"), Value: valid.Value}, {Key: []byte("snapshots/v2/b")}} {
		raw, err := json.Marshal(snapshotGenesis{Objects: []snapshotGenesisObject{valid, bad}})
		require.NoError(t, err)
		require.Error(t, ValidateSnapshotGenesis(raw))
		require.Error(t, ImportSnapshotGenesis(store, raw))
		require.Equal(t, []byte("old"), store.Get(valid.Key))
	}
}
