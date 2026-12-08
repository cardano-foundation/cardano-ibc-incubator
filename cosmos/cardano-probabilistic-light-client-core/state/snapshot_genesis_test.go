package state

import (
	"encoding/json"
	"errors"
	"testing"

	"cosmossdk.io/store/cachekv"
	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/prefix"
	storetypes "cosmossdk.io/store/types"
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

type snapshotReadTestStore struct {
	storetypes.KVStore
	readErr, closeErr error
	failOnOpen        bool
	closed            int
}

func (s *snapshotReadTestStore) Iterator(start, end []byte) storetypes.Iterator {
	it := &snapshotReadTestIterator{Iterator: s.KVStore.Iterator(start, end), store: s}
	if s.failOnOpen {
		it.err = s.readErr
	}
	return it
}

type snapshotReadTestIterator struct {
	storetypes.Iterator
	store *snapshotReadTestStore
	err   error
}

func (it *snapshotReadTestIterator) Next() {
	it.Iterator.Next()
	it.err = it.store.readErr
}

func (it *snapshotReadTestIterator) Valid() bool {
	return it.err == nil && it.Iterator.Valid()
}

func (it *snapshotReadTestIterator) Error() error {
	return errors.Join(it.err, it.Iterator.Error())
}

func (it *snapshotReadTestIterator) Close() error {
	it.store.closed++
	it.err = nil // Some IAVL iterators reset the read error on close.
	return errors.Join(it.Iterator.Close(), it.store.closeErr)
}

func TestSnapshotGenesisIteratorCompletion(t *testing.T) {
	first := snapshotGenesisObject{Key: []byte("snapshots/v2/a"), Value: []byte("one")}
	second := snapshotGenesisObject{Key: []byte("snapshots/v2/b"), Value: []byte("two")}
	readErr := errors.New("snapshot backend read failed")
	closeErr := errors.New("snapshot backend close failed")
	for _, tc := range []struct {
		name              string
		cached, prefixed  bool
		readErr, closeErr error
	}{
		{name: "normal exhaustion"},
		{name: "read fails after first record", readErr: readErr},
		{name: "close fails after normal exhaustion", closeErr: closeErr},
		{name: "cached normal exhaustion", cached: true},
		{name: "cache masks parent read failure", cached: true, readErr: readErr},
		{name: "cached close failure", cached: true, closeErr: closeErr},
		{name: "prefix normal exhaustion", prefixed: true},
		{name: "prefix masks parent read failure", prefixed: true, readErr: readErr},
		{name: "both read and close fail", readErr: readErr, closeErr: closeErr},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := dbadapter.Store{DB: dbm.NewMemDB()}
			parent := &snapshotReadTestStore{KVStore: db, readErr: tc.readErr, closeErr: tc.closeErr}
			var store storetypes.KVStore = parent
			if tc.prefixed {
				store = prefix.NewStore(parent, []byte("module/"))
			}
			store.Set(first.Key, first.Value)
			store.Set(second.Key, second.Value)
			objects := []snapshotGenesisObject{first, second}
			if tc.cached {
				store = cachekv.NewStore(parent)
				// A later cache entry can hide that the parent stopped early.
				last := snapshotGenesisObject{Key: []byte("snapshots/v2/c"), Value: []byte("three")}
				store.Set(last.Key, last.Value)
				objects = append(objects, last)
			}

			var backing storetypes.Iterator
			if tc.cached || tc.prefixed {
				reference := dbadapter.Store{DB: dbm.NewMemDB()}
				for _, row := range objects {
					reference.Set(row.Key, row.Value)
				}
				backing = reference.Iterator(nil, nil)
			}
			raw, err := ExportSnapshotGenesisWithIterator(store, backing)
			require.Equal(t, 1, parent.closed)
			if tc.readErr != nil || tc.closeErr != nil {
				require.Error(t, err)
				require.Nil(t, raw)
				if tc.closeErr != nil {
					require.ErrorIs(t, err, tc.closeErr)
				}
				if tc.readErr != nil && !tc.cached && !tc.prefixed {
					require.ErrorIs(t, err, tc.readErr)
				}
				return
			}
			require.NoError(t, err)
			want, err := json.Marshal(snapshotGenesis{Objects: objects})
			require.NoError(t, err)
			require.Equal(t, want, raw)
		})
	}
}

func TestSnapshotGenesisRequiresReliableCompletion(t *testing.T) {
	db := dbadapter.Store{DB: dbm.NewMemDB()}
	db.Set([]byte("snapshots/v2/a"), []byte("one"))
	readErr := errors.New("unreadable backing iterator")
	for _, wrap := range []struct {
		name  string
		store storetypes.KVStore
	}{
		{"cache", cachekv.NewStore(db)},
		{"prefix", prefix.NewStore(db, []byte("snapshots/v2/"))},
	} {
		t.Run(wrap.name, func(t *testing.T) {
			raw, err := ExportSnapshotGenesis(wrap.store)
			require.Error(t, err)
			require.Nil(t, raw)
		})
	}

	fault := &snapshotReadTestStore{KVStore: db, readErr: readErr, failOnOpen: true}
	require.Equal(t, []byte("one"), fault.Get([]byte("snapshots/v2/a")))
	for _, view := range []storetypes.KVStore{cachekv.NewStore(fault), prefix.NewStore(fault, []byte("snapshots/v2/"))} {
		raw, err := ExportSnapshotGenesisWithIterator(view, fault.Iterator(nil, nil))
		require.ErrorIs(t, err, readErr)
		require.Nil(t, raw)
	}
	empty := dbadapter.Store{DB: dbm.NewMemDB()}
	raw, err := ExportSnapshotGenesisWithIterator(cachekv.NewStore(empty), db.Iterator(nil, nil))
	require.Error(t, err)
	require.Nil(t, raw)
	raw, err = ExportSnapshotGenesisWithIterator(cachekv.NewStore(empty), empty.Iterator(nil, nil))
	require.NoError(t, err)
	require.JSONEq(t, `{"objects":[]}`, string(raw))
}
