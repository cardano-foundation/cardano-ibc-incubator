package state

import (
	"crypto/sha256"
	"encoding/binary"
	"math/big"
	"testing"

	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/gaskv"
	storetypes "cosmossdk.io/store/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

// A full stake table can be a small fraction of the retained pool registry.
// Charge each operation separately, including its first read of every page.
func TestEpochBatchesWithMaximumRetainedRegistry(t *testing.T) {
	meter := storetypes.NewInfiniteGasMeter()
	store := gaskv.NewStore(dbadapter.Store{DB: dbm.NewMemDB()}, meter, storetypes.KVGasConfig())
	var cp verificationCheckpoint
	build := func(kind byte, rows []SnapshotChange) SnapshotRoot {
		ordered, err := orderedSnapshotChanges(rows)
		require.NoError(t, err)
		root, err := NewSnapshotMap(store, cp.Scope, kind).PutBatch(SnapshotRoot{}, ordered)
		require.NoError(t, err)
		return root
	}
	oldCredit, err := encodeCredit(big.NewRat(1, 2*MaxStakeEntries))
	require.NoError(t, err)
	var registrations, stakes, credits []SnapshotChange
	next := &EpochContext{Epoch: 9}
	for i := uint64(0); i < MaxRetainedPoolIdentities; i++ {
		hash := sha256.Sum256(binary.BigEndian.AppendUint64(nil, i))
		key := hash[:28]
		record, err := encodeRegistration(storedRegistration{Epoch: 7, VRF: hash, Registered: i < MaxStakeEntries})
		require.NoError(t, err)
		registrations = append(registrations, SnapshotChange{key, record})
		if i >= MaxStakeEntries {
			continue
		}
		stakes = append(stakes, SnapshotChange{key, binary.BigEndian.AppendUint64(nil, 1)})
		credits = append(credits, SnapshotChange{key, oldCredit})
		name, err := poolName(key)
		require.NoError(t, err)
		next.StakeDistribution = append(next.StakeDistribution, &StakeDistributionEntry{PoolId: name, Stake: i + 2})
	}
	cp.Registry.Mark = registryProjection{Epoch: 7, Root: build(snapshotRegistry, registrations)}
	cp.Stake = stakeSnapshot{Epoch: 8, Root: build(snapshotStake, stakes), Total: MaxStakeEntries}
	cp.Credit = build(snapshotCredit, credits)

	// One producer exits. The final upload is short but credit still processes
	// every previous producer.
	next.StakeDistribution = next.StakeDistribution[:MaxStakeEntries-1]
	client := &ClientState{StorageVersion: StorageVersion, CurrentEpoch: 8, CheckpointReference: make([]byte, 32)}
	anchor := makeTestProbabilisticBlock(t, 42, 100, "")
	header := &ProbabilisticHeader{AnchorBlock: anchor, NewEpochContext: next}
	plan, err := BuildObservationPlan(client, header, nil, cp.Stake.Root.Rows, 4)
	require.NoError(t, err)
	begin := plan.Steps[0].ObservationChunk
	session := observationSession{Working: cp, TableRows: begin.TableRows, TableTotal: begin.TableTotal, TableDigest: sha256.Sum256([]byte("cardano-ibc.stake-table/v2\x00"))}
	copy(session.ExpectedTableDigest[:], begin.TableDigest)
	for i, n := range []int{1792, 1792, 1791} {
		chunk := plan.Steps[1+i].ObservationChunk
		require.Equal(t, uint32(ObservationAppendStake), chunk.Operation)
		require.Len(t, chunk.StakeRows, n*36)
		start := meter.GasConsumed()
		require.NoError(t, appendObservationStake(store, &session, chunk.StakeRows))
		require.LessOrEqual(t, meter.GasConsumed()-start, MaxVerificationWorkGas)
	}
	require.Equal(t, tableRoot(t, next), session.TableMithrilRoot)
	for i := range 3 {
		require.Equal(t, uint32(ObservationAdvanceCredit), plan.Steps[4+i].ObservationChunk.Operation)
		start := meter.GasConsumed()
		require.NoError(t, advanceObservationCredit(store, &session))
		require.LessOrEqual(t, meter.GasConsumed()-start, MaxVerificationWorkGas)
		require.Equal(t, uint64((i+1)*1792), session.CreditRows)
	}
	require.True(t, session.CreditReady)
	require.Equal(t, uint32(ObservationAppendBlocks), plan.Steps[7].ObservationChunk.Operation)
	expected, err := encodeCredit(big.NewRat(1, MaxStakeEntries))
	require.NoError(t, err)
	for i := range credits {
		credits[i].Value = expected
	}
	require.Equal(t, build(snapshotCredit, credits), session.NextCredit)
}
