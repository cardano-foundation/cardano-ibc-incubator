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
	const prefix = `{"objects":[`
	var buf bytes.Buffer
	buf.WriteString(prefix)
	status, err := appendSnapshotObjects(&buf, store.Iterator(nil, nil))
	if err != nil {
		return nil, errors.Join(status, err)
	}
	if status != nil {
		switch status.Error() {
		case "invalid cacheMergeIterator", "invalid prefixIterator":
			if err := verifySnapshotReverse(store, buf.Bytes()[len(prefix):], status); err != nil {
				return nil, err
			}
		default:
			return nil, status
		}
	}
	buf.WriteString("]}")
	return buf.Bytes(), nil
}

// Read the terminal status before Close, which can clear a backend read error.
// Keep it separate from encoding and close errors, which always fail the export.
func appendSnapshotObjects(buf *bytes.Buffer, it storetypes.Iterator) (status, err error) {
	defer func() { err = errors.Join(err, it.Close()) }()
	start := buf.Len()
	encoder := json.NewEncoder(buf)
	for ; it.Valid(); it.Next() {
		if buf.Len() > start {
			buf.WriteByte(',')
		}
		if err := encoder.Encode(snapshotGenesisObject{Key: it.Key(), Value: it.Value()}); err != nil {
			return nil, err
		}
		buf.Truncate(buf.Len() - 1) // Drop the newline added by Encode.
	}
	return it.Error(), nil
}

// The SDK cache and prefix iterators report the same untyped error on normal
// exhaustion and on a failed parent scan. Before accepting that status, check
// every encoded record against an independent reverse scan of the same view.
func verifySnapshotReverse(store storetypes.KVStore, records []byte, forwardStatus error) (err error) {
	it := store.ReverseIterator(nil, nil)
	defer func() { err = errors.Join(err, it.Close()) }()
	var row bytes.Buffer
	encoder := json.NewEncoder(&row)
	for ; it.Valid(); it.Next() {
		row.Reset()
		if err := encoder.Encode(snapshotGenesisObject{Key: it.Key(), Value: it.Value()}); err != nil {
			return errors.Join(forwardStatus, err)
		}
		rest, ok := bytes.CutSuffix(records, bytes.TrimSuffix(row.Bytes(), []byte("\n")))
		if !ok {
			return fmt.Errorf("snapshot genesis iterators disagree: %w", forwardStatus)
		}
		records = bytes.TrimSuffix(rest, []byte(","))
	}
	reverseStatus := it.Error()
	if reverseStatus == nil || reverseStatus.Error() != forwardStatus.Error() {
		return errors.Join(forwardStatus, reverseStatus)
	}
	if len(records) != 0 {
		return fmt.Errorf("snapshot genesis reverse scan ended early: %w", forwardStatus)
	}
	return nil
}
