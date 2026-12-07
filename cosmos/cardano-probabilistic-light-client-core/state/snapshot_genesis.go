package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	storetypes "cosmossdk.io/store/types"
)

type snapshotGenesisObject struct{ Key, Value []byte }
type snapshotGenesis struct {
	Objects []snapshotGenesisObject `json:"objects"`
	index   map[string]int
}

func ValidateSnapshotGenesis(raw []byte) error {
	_, err := decodeSnapshotGenesis(raw)
	return err
}

func decodeSnapshotGenesis(raw []byte) (snapshotGenesis, error) {
	var genesis snapshotGenesis
	if len(raw) == 0 {
		return genesis, nil
	}
	if err := json.Unmarshal(raw, &genesis); err != nil {
		return snapshotGenesis{}, err
	}
	genesis.index = make(map[string]int, len(genesis.Objects))
	for i, object := range genesis.Objects {
		_, duplicate := genesis.index[string(object.Key)]
		if !bytes.HasPrefix(object.Key, []byte("snapshots/v2/")) || len(object.Key) > 256 || len(object.Value) == 0 || len(object.Value) > MaxBlockCBORBytes || duplicate {
			return snapshotGenesis{}, fmt.Errorf("invalid or duplicate snapshot genesis object")
		}
		genesis.index[string(object.Key)] = i
	}
	return genesis, nil
}

func ImportSnapshotGenesis(store storetypes.KVStore, raw []byte) error {
	genesis, err := decodeSnapshotGenesis(raw)
	if err != nil {
		return err
	}
	genesis.write(store)
	return nil
}

func (g *snapshotGenesis) write(store storetypes.KVStore) {
	for _, object := range g.Objects {
		store.Set(object.Key, object.Value)
	}
}

func ExportSnapshotGenesis(store storetypes.KVStore) ([]byte, error) {
	return ExportSnapshotGenesisWithIterator(store, nil)
}

// ExportSnapshotGenesisWithIterator checks the export view against the host's
// unwrapped snapshot store. It closes both iterators before returning any JSON.
func ExportSnapshotGenesisWithIterator(store storetypes.KVStore, backing storetypes.Iterator) (raw []byte, err error) {
	it := store.Iterator(nil, nil)
	defer func() {
		err = errors.Join(err, it.Close())
		if backing != nil {
			err = errors.Join(err, backing.Close())
		}
		if err != nil {
			raw = nil
		}
	}()
	const prefix = `{"objects":[`
	var buf bytes.Buffer
	buf.WriteString(prefix)
	encoder := json.NewEncoder(&buf)
	for ; it.Valid(); it.Next() {
		key, value := it.Key(), it.Value()
		if backing != nil {
			if !backing.Valid() || !bytes.Equal(key, backing.Key()) || !bytes.Equal(value, backing.Value()) {
				return nil, errors.Join(errors.New("snapshot export differs from the backing store"), backing.Error())
			}
			backing.Next()
		}
		if buf.Len() > len(prefix) {
			buf.WriteByte(',')
		}
		if err := encoder.Encode(snapshotGenesisObject{Key: key, Value: value}); err != nil {
			return nil, err
		}
		buf.Truncate(buf.Len() - 1) // Drop the newline added by Encode.
	}
	status := it.Error()
	if backing != nil {
		if backing.Valid() {
			return nil, errors.Join(errors.New("snapshot export ended before the backing store"), status)
		}
		if err := backing.Error(); err != nil {
			return nil, errors.Join(err, status)
		}
		if ambiguousIteratorEnd(status) {
			status = nil
		}
	}
	if status != nil {
		return nil, status
	}
	buf.WriteString("]}")
	return buf.Bytes(), nil
}

// Both pinned SDK wrappers return these errors even after normal exhaustion.
func ambiguousIteratorEnd(err error) bool {
	return err != nil && (err.Error() == "invalid cacheMergeIterator" || err.Error() == "invalid prefixIterator")
}
