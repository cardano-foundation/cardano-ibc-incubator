package state

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/gaskv"
	storetypes "cosmossdk.io/store/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

// This experiment isolates snapshot ownership versus paged copying. It is not
// an alternative recovery implementation or a measurement of full host tx gas.
func TestSharedStoreCostComparison(t *testing.T) {
	if os.Getenv("RUN_STORE_COMPARISON") != "1" {
		t.Skip("explicit measurement only")
	}
	type result struct {
		RawCopyGas         uint64 `json:"raw_copy_store_gas_lower_bound"`
		RawCopyBytes       int    `json:"raw_copy_key_value_bytes_lower_bound"`
		Pools              int    `json:"pools"`
		Pages              int    `json:"pages"`
		PageBytes          int    `json:"page_bytes"`
		SharedGas          uint64 `json:"shared_adoption_store_gas"`
		SharedBytes        int    `json:"shared_added_key_value_bytes"`
		CopyGas            uint64 `json:"copy_adoption_store_gas"`
		CopyPeak           uint64 `json:"copy_peak_batch_store_gas"`
		CopyBatches        int    `json:"copy_batches_128_pages"`
		CopyBytes          int    `json:"copy_added_key_value_bytes"`
		SharedReleaseGas   uint64 `json:"shared_release_store_gas"`
		CopyReleaseGas     uint64 `json:"copy_release_store_gas"`
		CopyReleaseBatches int    `json:"copy_release_batches"`
	}
	var results []result
	for _, count := range []int{65, 1000, 4000} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			client, consensus := compactTrustedFixture(t, count)
			source := dbadapter.Store{DB: dbm.NewMemDB()}
			private := dbadapter.Store{DB: dbm.NewMemDB()}
			ctx := Context{Time: time.Unix(0, int64(consensus.Timestamp)), Height: 1, SelfHeight: NewHostHeight(0, 1), Snapshots: func() (storetypes.KVStore, error) { return source, nil }}
			thin, _, err := initializeTrusted(t, ctx, jsonTestCodec{}, private, client, consensus)
			require.NoError(t, err)
			cp, _, err := currentVerificationCheckpoint(ctx, thin)
			require.NoError(t, err)
			// Isolate pool/history map storage from packet objects and checkpoint metadata.
			cp.PacketReference = [32]byte{}
			type tree struct {
				kind byte
				root SnapshotRoot
			}
			mk, ek := snapshotRegistry, snapshotRegistry
			if cp.Registry.Mark.Bindings {
				mk = snapshotBindings
			}
			if cp.Registry.Effective.Bindings {
				ek = snapshotBindings
			}
			trees := []tree{{snapshotRegistry, cp.Registry.Records}, {mk, cp.Registry.Mark.Root}, {ek, cp.Registry.Effective.Root}, {snapshotStake, cp.Stake.Root}, {snapshotCredit, cp.Credit}, {snapshotProduction, cp.Production}, {snapshotCounters, cp.Counters}, {snapshotSettledHistory, cp.SettledHistory}}
			// Walk only reachable pages, not historical or queued garbage. Postorder
			// allows the copied reference counts to be rebuilt by production save().
			type page struct {
				kind byte
				root SnapshotRoot
			}
			var pages []page
			seen := map[string]bool{}
			var walk func(byte, SnapshotRoot)
			walk = func(kind byte, root SnapshotRoot) {
				if root.Rows == 0 {
					return
				}
				key := fmt.Sprintf("%d/%x", kind, root.Hash)
				if seen[key] {
					return
				}
				seen[key] = true
				m := NewSnapshotMap(source, cp.Scope, kind)
				raw := source.Get(m.key(root.Hash))
				p, err := decodeSnapshotPage(raw, m.kind)
				require.NoError(t, err)
				if p.Children != nil {
					for _, c := range p.Children {
						if c.Rows > 0 {
							walk(kind, SnapshotRoot{Hash: c.Hash, Rows: c.Rows})
						}
					}
				}
				pages = append(pages, page{kind, root})
			}
			for _, tr := range trees {
				walk(tr.kind, tr.root)
			}
			r := result{Pools: count, Pages: len(pages)}
			for _, p := range pages {
				r.PageBytes += len(source.Get(NewSnapshotMap(source, cp.Scope, p.kind).key(p.root.Hash)))
			}
			bytesIn := func(s storetypes.KVStore) int {
				n := 0
				it := s.Iterator(nil, nil)
				defer it.Close()
				for ; it.Valid(); it.Next() {
					n += len(it.Key()) + len(it.Value())
				}
				return n
			}
			before := bytesIn(source)
			meter := storetypes.NewInfiniteGasMeter()
			metered := gaskv.NewStore(source, meter, storetypes.KVGasConfig())
			require.NoError(t, pinCheckpointContents(metered, cp, []byte("recovered-client")))
			r.SharedGas = meter.GasConsumed()
			r.SharedBytes = bytesIn(source) - before
			destination := dbadapter.Store{DB: dbm.NewMemDB()}
			for start := 0; start < len(pages); start += 128 {
				end := min(start+128, len(pages))
				meter = storetypes.NewInfiniteGasMeter()
				src := gaskv.NewStore(source, meter, storetypes.KVGasConfig())
				dst := gaskv.NewStore(destination, meter, storetypes.KVGasConfig())
				// A fresh map cache per batch models resuming in another transaction.
				maps := map[byte]*SnapshotMap{}
				for _, p := range pages[start:end] {
					m := maps[p.kind]
					if m == nil {
						m = NewSnapshotMap(dst, cp.Scope, p.kind)
						maps[p.kind] = m
					}
					raw := src.Get(m.key(p.root.Hash))
					require.Equal(t, p.root.Hash, m.digest(raw))
					decoded, err := decodeSnapshotPage(raw, m.kind)
					require.NoError(t, err)
					copied, err := m.save(decoded)
					require.NoError(t, err)
					require.Equal(t, p.root, copied)
				}
				if end == len(pages) {
					require.NoError(t, pinCheckpointContents(dst, cp, []byte("recovered-client")))
				}
				r.CopyGas += meter.GasConsumed()
				r.CopyPeak = max(r.CopyPeak, meter.GasConsumed())
				r.CopyBatches++
			}
			r.CopyBytes = bytesIn(destination)
			// Optimistic lower bound only. These pages have no ownership or
			// reference metadata and cannot safely use production cleanup.
			rawDestination := dbadapter.Store{DB: dbm.NewMemDB()}
			meter = storetypes.NewInfiniteGasMeter()
			rawSource := gaskv.NewStore(source, meter, storetypes.KVGasConfig())
			rawTarget := gaskv.NewStore(rawDestination, meter, storetypes.KVGasConfig())
			for _, p := range pages {
				key := NewSnapshotMap(source, cp.Scope, p.kind).key(p.root.Hash)
				rawTarget.Set(key, rawSource.Get(key))
			}
			r.RawCopyGas = meter.GasConsumed()
			r.RawCopyBytes = bytesIn(rawDestination)

			// Read every adopted record after reconstructing maps. This confirms page
			// hashes and contents survive transaction/cache boundaries.
			for _, tr := range trees {
				if tr.root.Rows == 0 {
					continue
				}
				a, err := NewSnapshotMap(source, cp.Scope, tr.kind).entries(tr.root, 0)
				require.NoError(t, err)
				b, err := NewSnapshotMap(destination, cp.Scope, tr.kind).entries(tr.root, 0)
				require.NoError(t, err)
				require.Equal(t, a, b)
			}
			empty := &verificationCheckpoint{Scope: cp.Scope}
			meter = storetypes.NewInfiniteGasMeter()
			require.NoError(t, pinCheckpointContents(gaskv.NewStore(source, meter, storetypes.KVGasConfig()), empty, []byte("recovered-client")))
			r.SharedReleaseGas = meter.GasConsumed()
			meter = storetypes.NewInfiniteGasMeter()
			require.NoError(t, pinCheckpointContents(gaskv.NewStore(destination, meter, storetypes.KVGasConfig()), empty, []byte("recovered-client")))
			r.CopyReleaseGas = meter.GasConsumed()
			// Each collector call is separately bounded. Continue while queue entries
			// exist, since a pass may clear live entries without removing a page.
			for kind := snapshotRegistry; kind <= snapshotSettledHistory; kind++ {
				for {
					m := NewSnapshotMap(destination, cp.Scope, kind)
					prefix := m.gcKey([32]byte{})
					prefix = prefix[:len(prefix)-32]
					it := storetypes.KVStorePrefixIterator(destination, prefix)
					has := it.Valid()
					it.Close()
					if !has {
						break
					}
					meter = storetypes.NewInfiniteGasMeter()
					_, err := NewSnapshotMap(gaskv.NewStore(destination, meter, storetypes.KVGasConfig()), cp.Scope, kind).Collect(128)
					require.NoError(t, err)
					r.CopyReleaseGas += meter.GasConsumed()
					r.CopyReleaseBatches++
				}
			}
			require.Zero(t, bytesIn(destination))
			// The original owner still has its data after the recovered owner releases.
			for _, tr := range trees {
				_, err := NewSnapshotMap(source, cp.Scope, tr.kind).entries(tr.root, 0)
				require.NoError(t, err)
			}
			results = append(results, r)
			encoded, _ := json.Marshal(r)
			t.Log(string(encoded))
		})
	}
	if path := os.Getenv("STORE_COMPARISON_OUTPUT"); path != "" {
		raw, err := json.MarshalIndent(results, "", "  ")
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, append(raw, '\n'), 0644))
	}
}
