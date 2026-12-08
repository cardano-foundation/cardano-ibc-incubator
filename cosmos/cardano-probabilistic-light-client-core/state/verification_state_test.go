package state

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/gaskv"
	storetypes "cosmossdk.io/store/types"
	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger/common"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

func compactTrustedFixture(t *testing.T, count int) (*ClientState, *ConsensusState) {
	t.Helper()
	file, err := os.Open("../testdata/native-recovery.json.gz")
	require.NoError(t, err)
	defer file.Close()
	reader, err := gzip.NewReader(file)
	require.NoError(t, err)
	defer reader.Close()
	var fixture struct {
		Client    *ClientState
		Consensus *ConsensusState
	}
	require.NoError(t, json.NewDecoder(reader).Decode(&fixture))
	cs := fixture.Client
	for i := len(cs.EpochStakeDistribution); i < count; i++ {
		hash := sha256.Sum256([]byte(fmt.Sprintf("compact-registry-%d", i)))
		binding := &PoolRegistrationBinding{PoolId: common.PoolId(hash[:28]).String(), VrfKeyHash: hash[:], FirstRegistrationSlot: 1}
		cs.LatestCheckpointPoolRegistry.Pools = append(cs.LatestCheckpointPoolRegistry.Pools, &PoolRegistrationRecord{Registration: binding, Registered: true})
		cs.LatestCheckpointPoolRegistry.Mark = append(cs.LatestCheckpointPoolRegistry.Mark, binding)
		cs.LatestCheckpointPoolRegistry.Effective = append(cs.LatestCheckpointPoolRegistry.Effective, binding)
		cs.EpochStakeDistribution = append(cs.EpochStakeDistribution, &StakeDistributionEntry{PoolId: binding.PoolId, Stake: 1, VrfKeyHash: binding.VrfKeyHash, FirstRegistrationSlot: 1})
	}
	var total uint64
	for _, row := range cs.EpochStakeDistribution {
		total += row.Stake
	}
	for _, row := range cs.EpochStakeDistribution {
		row.RelativeStakeNumerator = row.Stake
		row.RelativeStakeDenominator = total
	}
	cs.EpochContexts[0].StakeDistribution = cs.EpochStakeDistribution
	fixture.Consensus.PoolRegistry = clonePoolRegistry(cs.LatestCheckpointPoolRegistry)
	return cs, fixture.Consensus
}

func TestSnapshotPublicStateAndFreezeWith5376Pools(t *testing.T) {
	client, consensus := compactTrustedFixture(t, 5376)
	meter := storetypes.NewInfiniteGasMeter()
	shared := gaskv.NewStore(dbadapter.Store{DB: dbm.NewMemDB()}, meter, storetypes.KVGasConfig())
	private := gaskv.NewStore(dbadapter.Store{DB: dbm.NewMemDB()}, meter, storetypes.KVGasConfig())
	ctx := Context{Time: time.Unix(0, int64(consensus.Timestamp)), Height: 1, SelfHeight: NewHostHeight(0, 1), GasConsumed: meter.GasConsumed, ConsumeGas: meter.ConsumeGas, Snapshots: func() (storetypes.KVStore, error) { return shared, nil }}
	cdc := jsonTestCodec{}
	thin, compact, err := initializeTrusted(t, ctx, cdc, private, client, consensus)
	require.NoError(t, err)
	require.LessOrEqual(t, len(cdc.EncodeClient(thin)), MaxClientBytes)
	require.LessOrEqual(t, len(cdc.EncodeConsensus(compact)), MaxConsensusBytes)
	require.NoError(t, thin.Validate())
	require.NoError(t, compact.ValidateBasic())
	checkpoint, _, err := currentVerificationCheckpoint(ctx, thin)
	require.NoError(t, err)
	key, err := poolKey(client.EpochStakeDistribution[0].PoolId)
	require.NoError(t, err)
	pool, found, err := lookupBinding(shared, checkpoint.Scope, checkpoint.Registry.Effective, key)
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, client.EpochStakeDistribution[0].VrfKeyHash, pool.VrfKeyHash)
	start := meter.GasConsumed()
	thin.UpdateStateOnMisbehaviour(ctx, cdc, private, nil)
	require.Less(t, meter.GasConsumed()-start, uint64(1000000), "freezing must not read or rewrite the registry")
	frozen, found := GetClientState(private, cdc)
	require.True(t, found)
	require.Equal(t, Frozen, frozen.Status(ctx, private, cdc))
	require.Equal(t, thin.CheckpointReference, frozen.CheckpointReference)
}

func TestSharedSnapshotOwnershipAcrossClients(t *testing.T) {
	client, consensus := compactTrustedFixture(t, 13)
	shared := dbadapter.Store{DB: dbm.NewMemDB()}
	ctx := Context{Time: time.Unix(0, int64(consensus.Timestamp)), Height: 1, SelfHeight: NewHostHeight(0, 1), Snapshots: func() (storetypes.KVStore, error) { return shared, nil }}
	first := dbadapter.Store{DB: dbm.NewMemDB()}
	second := dbadapter.Store{DB: dbm.NewMemDB()}
	cdc := jsonTestCodec{}
	a, _, err := initializeTrusted(t, ctx, cdc, first, client, consensus)
	require.NoError(t, err)
	b, _, err := initializeTrusted(t, ctx, cdc, second, client, consensus)
	require.NoError(t, err)
	require.NotEqual(t, a.StorageNamespace, b.StorageNamespace)
	require.Equal(t, a.CheckpointReference, b.CheckpointReference)
	checkpoint, _, err := currentVerificationCheckpoint(ctx, a)
	require.NoError(t, err)
	mapStore := NewSnapshotMap(shared, checkpoint.Scope, snapshotRegistry)
	// Dropping one owner's root must not delete the second client's pages.
	require.NoError(t, mapStore.Pin(append(namespaceOwner(a.StorageNamespace, a.VerificationGeneration, OwnerCurrentCheckpoint, nil), checkpointOwnerRegistrations), SnapshotRoot{}))
	for i := 0; i < 8; i++ {
		_, err = mapStore.Collect(8)
		require.NoError(t, err)
	}
	key, err := poolKey(client.EpochStakeDistribution[0].PoolId)
	require.NoError(t, err)
	_, present, err := mapStore.Lookup(checkpoint.Registry.Records, key)
	require.NoError(t, err)
	require.True(t, present)
}

func TestLazyProductionProjectionMatchesLegacyRules(t *testing.T) {
	store := dbadapter.Store{DB: dbm.NewMemDB()}
	scope := [32]byte{3}
	key := bytes.Repeat([]byte{2}, 28)
	name, _ := poolName(key)
	legacy := &PoolProductionRecord{PoolId: name, CompletedEpochsBitmap: 0b10001, ProducedCurrentEpoch: true}
	root, err := NewSnapshotMap(store, scope, snapshotProduction).Put(SnapshotRoot{}, key, encodeProduction(10, legacy))
	require.NoError(t, err)
	for distance := uint64(0); distance <= 7; distance++ {
		copy := *legacy
		records := map[string]*PoolProductionRecord{name: &copy}
		require.NoError(t, advanceProductionEpoch(records, 10, 10+distance))
		got, err := lookupProduction(store, scope, root, key, 10+distance)
		require.NoError(t, err)
		want := records[name]
		if want == nil {
			want = &PoolProductionRecord{PoolId: name}
		}
		require.Equal(t, want, got)
	}
}

func TestBoundedTrustedBootstrapImport5376Pools(t *testing.T) {
	client, consensus := compactTrustedFixture(t, 5376)
	temporary := dbadapter.Store{DB: dbm.NewMemDB()}
	compact, initial, steps, err := buildTrustedBootstrap(t, temporary, client, consensus)
	require.NoError(t, err)
	require.Greater(t, len(steps), 20)
	meter := storetypes.NewInfiniteGasMeter()
	shared := gaskv.NewStore(dbadapter.Store{DB: dbm.NewMemDB()}, meter, storetypes.KVGasConfig())
	private := gaskv.NewStore(dbadapter.Store{DB: dbm.NewMemDB()}, meter, storetypes.KVGasConfig())
	ctx := Context{Time: time.Unix(0, int64(consensus.Timestamp)), Height: 1, SelfHeight: NewHostHeight(0, 1), Snapshots: func() (storetypes.KVStore, error) { return shared, nil }, ConsumeGas: meter.ConsumeGas, GasConsumed: meter.GasConsumed}
	cdc := jsonTestCodec{}
	require.NoError(t, compact.Initialize(ctx, cdc, private, initial))
	fresh, found := GetClientState(private, cdc)
	require.True(t, found)
	require.True(t, fresh.BootstrapPending)
	require.Equal(t, Active, fresh.Status(ctx, private, cdc))
	// Another uploader cannot turn an authentic batch into enough small
	// imports to exhaust the initialization sequence budget.
	var pages []bootstrapPage
	_, err = cbor.Decode(steps[0].ObservationChunk.Objects, &pages)
	require.NoError(t, err)
	require.Len(t, pages, maxBootstrapPagesPerStep)
	fragment := *steps[0].ObservationChunk
	fragment.Objects, err = cbor.Encode(pages[:1])
	require.NoError(t, err)
	before := bytes.Clone(shared.Get(bootstrapProgressKey(fresh)))
	require.ErrorContains(t, fresh.VerifyClientMessage(ctx, cdc, private, &ProbabilisticHeader{ObservationChunk: &fragment}), "differs from the initialized plan")
	require.Equal(t, before, shared.Get(bootstrapProgressKey(fresh)))
	for _, step := range steps {
		start := meter.GasConsumed()
		runObservationStep(t, ctx, cdc, private, fresh, step)
		require.Less(t, meter.GasConsumed()-start, MaxOperationGas)
	}
	require.False(t, fresh.BootstrapPending)
	cp, _, err := currentVerificationCheckpoint(ctx, fresh)
	require.NoError(t, err)
	require.Equal(t, uint64(5376), cp.Stake.Root.Rows)
	require.Equal(t, compact.CheckpointReference, fresh.CheckpointReference)
}

func TestBootstrapImportsSharedChildrenAfterAllParents(t *testing.T) {
	client, consensus := compactTrustedFixture(t, 256)
	registry := client.LatestCheckpointPoolRegistry
	// Two registrations changed since the effective snapshot. Only the first
	// change is also present in the mark snapshot, so the snapshots share most
	// of their pages without sharing their roots.
	for i := 0; i < 2; i++ {
		binding := *registry.Pools[i].Registration
		binding.VrfKeyHash = bytes.Clone(binding.VrfKeyHash)
		binding.VrfKeyHash[0] ^= 1
		registry.Pools[i].Registration = &binding
		if i == 0 {
			for j, mark := range registry.Mark {
				if mark.PoolId == binding.PoolId {
					registry.Mark[j] = &binding
				}
			}
		}
	}
	consensus.PoolRegistry = clonePoolRegistry(registry)
	compact, initial, steps, err := buildTrustedBootstrap(t, dbadapter.Store{DB: dbm.NewMemDB()}, client, consensus)
	require.NoError(t, err)
	var manifest bootstrapManifest
	_, err = cbor.Decode(compact.BootstrapObjects, &manifest)
	require.NoError(t, err)
	require.True(t, manifest.Checkpoint.Registry.Mark.Bindings)
	require.True(t, manifest.Checkpoint.Registry.Effective.Bindings)
	require.NotEqual(t, manifest.Checkpoint.Registry.Mark.Root, manifest.Checkpoint.Registry.Effective.Root)
	shared := dbadapter.Store{DB: dbm.NewMemDB()}
	private := dbadapter.Store{DB: dbm.NewMemDB()}
	ctx := bootstrapContext(initial, shared)
	cdc := jsonTestCodec{}
	require.NoError(t, compact.Initialize(ctx, cdc, private, initial))
	fresh, found := GetClientState(private, cdc)
	require.True(t, found)
	for _, step := range steps {
		runObservationStep(t, ctx, cdc, private, fresh, step)
	}
	require.False(t, fresh.BootstrapPending)
	checkpoint, _, err := currentVerificationCheckpoint(ctx, fresh)
	require.NoError(t, err)
	require.Equal(t, manifest.Checkpoint.Registry, checkpoint.Registry)
}

func TestCleanupRetiresOnlyExpiredPendingBootstraps(t *testing.T) {
	client, consensus := compactTrustedFixture(t, 256)
	compact, initial, steps, err := buildTrustedBootstrap(t, dbadapter.Store{DB: dbm.NewMemDB()}, client, consensus)
	require.NoError(t, err)
	require.Greater(t, len(steps), 3)

	for _, sharedPages := range []bool{false, true} {
		t.Run(fmt.Sprintf("shared=%t", sharedPages), func(t *testing.T) {
			shared := dbadapter.Store{DB: dbm.NewMemDB()}
			ctx := bootstrapContext(consensus, shared)
			cdc := jsonTestCodec{}
			start := func(period time.Duration) (*ClientState, storetypes.KVStore) {
				candidate := *compact
				candidate.TrustingPeriod = period
				private := dbadapter.Store{DB: dbm.NewMemDB()}
				require.NoError(t, candidate.Initialize(ctx, cdc, private, initial))
				pending, found := GetClientState(private, cdc)
				require.True(t, found)
				runObservationStep(t, ctx, cdc, private, pending, steps[0])
				return pending, private
			}
			subject, private := start(time.Hour)
			var other *ClientState
			var otherPrivate storetypes.KVStore
			if sharedPages {
				other, otherPrivate = start(2 * time.Hour)
			}
			key := bootstrapProgressKey(subject)
			before := bytes.Clone(shared.Get(key))
			ctx.Time = ctx.Time.Add(time.Hour - time.Nanosecond)
			require.NoError(t, subject.ContinueMaintenance(ctx, cdc, private, ObservationCleanup))
			require.Equal(t, before, shared.Get(key))
			runObservationStep(t, ctx, cdc, private, subject, steps[1])

			ctx.Time = ctx.Time.Add(time.Nanosecond)
			require.Equal(t, Expired, subject.Status(ctx, private, cdc))
			require.NoError(t, subject.ContinueMaintenance(ctx, cdc, private, ObservationCleanup))
			require.False(t, shared.Has(key))
			require.ErrorContains(t, subject.VerifyClientMessage(ctx, cdc, private, steps[2]), "bootstrap progress is missing")

			for range 32 {
				require.NoError(t, subject.ContinueMaintenance(ctx, cdc, private, ObservationCleanup))
			}
			if sharedPages {
				require.Equal(t, Active, other.Status(ctx, otherPrivate, cdc))
				for _, step := range steps[1:] {
					runObservationStep(t, ctx, cdc, otherPrivate, other, step)
				}
				require.False(t, other.BootstrapPending)
			} else {
				for _, prefix := range []string{"pages/", "pins/", "garbage/", "references/"} {
					it := storetypes.KVStorePrefixIterator(shared, []byte("snapshots/v2/"+prefix))
					remaining := it.Valid()
					require.NoError(t, it.Close())
					require.False(t, remaining, "retired bootstrap retained %s", prefix)
				}
			}
		})
	}
}
