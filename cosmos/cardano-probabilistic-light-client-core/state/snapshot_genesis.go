package state

import (
	"bytes"
	"encoding/json"
	"fmt"

	storetypes "cosmossdk.io/store/types"
)

type snapshotGenesisObject struct{ Key, Value []byte }
type snapshotGenesis struct {
	Objects []snapshotGenesisObject `json:"objects"`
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
	seen := map[string]bool{}
	for _, object := range genesis.Objects {
		if !bytes.HasPrefix(object.Key, []byte("snapshots/v2/")) || len(object.Key) > 256 || len(object.Value) == 0 || len(object.Value) > MaxBlockCBORBytes || seen[string(object.Key)] {
			return snapshotGenesis{}, fmt.Errorf("invalid or duplicate snapshot genesis object")
		}
		seen[string(object.Key)] = true
	}
	return genesis, nil
}

func ImportSnapshotGenesis(store storetypes.KVStore, raw []byte) error {
	genesis, err := decodeSnapshotGenesis(raw)
	if err != nil {
		return err
	}
	for _, object := range genesis.Objects {
		store.Set(object.Key, object.Value)
	}
	return nil
}

func ExportSnapshotGenesis(store storetypes.KVStore) ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteString(`{"objects":[`)
	encoder := json.NewEncoder(&buf)
	iterator := store.Iterator(nil, nil)
	defer iterator.Close()
	for iterator.Valid() {
		if err := encoder.Encode(snapshotGenesisObject{Key: iterator.Key(), Value: iterator.Value()}); err != nil {
			return nil, err
		}
		// Keep the compact genesis format by removing Encode's trailing newline.
		buf.Truncate(buf.Len() - 1)
		iterator.Next()
		if iterator.Valid() {
			buf.WriteByte(',')
		}
	}
	buf.WriteString("]}")
	return buf.Bytes(), nil
}
