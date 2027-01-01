package state

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"math/big"
	"testing"
	"time"

	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/gaskv"
	"cosmossdk.io/store/prefix"
	storetypes "cosmossdk.io/store/types"
	"github.com/blinklabs-io/gouroboros/cbor"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

func upgradeStores(t *testing.T, f *compactExpiryFixture) (storetypes.KVStore, storetypes.KVStore) {
	t.Helper()
	ibc := dbadapter.Store{DB: dbm.NewMemDB()}
	ibc.Set([]byte("nextClientSequence"), binary.BigEndian.AppendUint64(nil, 4))
	private := prefix.NewStore(ibc, []byte("clients/"+ModuleName+"-1/"))
	it := f.private.Iterator(nil, nil)
	for ; it.Valid(); it.Next() {
		private.Set(bytes.Clone(it.Key()), bytes.Clone(it.Value()))
	}
	require.NoError(t, it.Close())
	old := *f.client
	old.StorageVersion = 2
	raw := f.cdc.EncodeClient(&old)
	private.Set([]byte("clientState"), raw)
	f.shared.Set(namespaceKey(old.StorageNamespace), raw)
	return ibc, private
}

func TestMigrateRetainedProofsAndReceipts(t *testing.T) {
	f, original, base, _ := publishedRetentionFixture(t)
	ibc, private := upgradeStores(t, f)
	old := []byte("clients/" + ModuleName + "-0/clientState")
	inline := f.cdc.EncodeClient(&ClientState{ChainId: "old", StorageVersion: 0})
	ibc.Set(old, inline)
	before, ok := GetConsensusState(private, f.cdc, f.client.LatestHeight)
	require.True(t, ok)
	stamp := private.Get(ProcessedTimeKey(f.client.LatestHeight))
	require.NotEmpty(t, stamp)
	require.NoError(t, Migrate2to3(f.shared, ibc, f.cdc, f.ctx.Time))
	require.Equal(t, inline, ibc.Get(old))
	client, ok := GetClientState(private, f.cdc)
	require.True(t, ok)
	require.Equal(t, f.cdc.EncodeClient(f.client), f.cdc.EncodeClient(client))
	require.Equal(t, Active, client.Status(f.ctx, private, f.cdc))
	after, ok := GetConsensusState(private, f.cdc, client.LatestHeight)
	require.True(t, ok)
	require.Equal(t, before, after)
	require.Equal(t, stamp, private.Get(ProcessedTimeKey(client.LatestHeight)))
	_, err := QueryVerification(f.ctx, f.cdc, &QueryVerificationRequest{Namespace: client.StorageNamespace, Generation: client.VerificationGeneration, Kind: uint32(QueryCheckpoint), CheckpointReference: base, ReceiptId: original})
	require.NoError(t, err)
	it := storetypes.KVStorePrefixIterator(f.shared, observationSessionKey(client.StorageNamespace, client.VerificationGeneration, nil))
	require.False(t, it.Valid())
	require.NoError(t, it.Close())
}

func TestMigrateDoesNotRenewTrust(t *testing.T) {
	for _, status := range []Status{Frozen, Expired} {
		f := newSnapshotExpiryFixture(t)
		if status == Frozen {
			f.client.FrozenHeight = FrozenHeight
		}
		ibc, private := upgradeStores(t, f)
		f.ctx.Time = f.ctx.Time.Add(72 * time.Hour)
		require.NoError(t, Migrate2to3(f.shared, ibc, f.cdc, f.ctx.Time))
		client, ok := GetClientState(private, f.cdc)
		require.True(t, ok)
		require.Equal(t, status, client.Status(f.ctx, private, f.cdc))
	}
}

func TestMigrateRollsBackBothStores(t *testing.T) {
	f := newSnapshotExpiryFixture(t)
	ibc, private := upgradeStores(t, f)
	v2 := private.Get([]byte("clientState"))
	other := []byte("clients/" + ModuleName + "-2/clientState")
	ibc.Set(other, f.cdc.EncodeClient(&ClientState{StorageVersion: 4}))
	require.ErrorContains(t, Migrate2to3(f.shared, ibc, f.cdc, f.ctx.Time), "expected storage version 2")
	require.Equal(t, v2, private.Get([]byte("clientState")))
	require.Equal(t, v2, f.shared.Get(namespaceKey(f.client.StorageNamespace)))
	ibc.Set(other, []byte("malformed"))
	require.ErrorContains(t, Migrate2to3(f.shared, ibc, f.cdc, f.ctx.Time), "invalid stored Cardano client")
	require.Equal(t, v2, private.Get([]byte("clientState")))
	ibc.Delete(other)
	f.shared.Delete(namespaceKey(f.client.StorageNamespace))
	require.ErrorContains(t, Migrate2to3(f.shared, ibc, f.cdc, f.ctx.Time), "namespace disagree")
	f.shared.Set(namespaceKey(f.client.StorageNamespace), v2)
	scope := retentionFixtureScope(t, f)
	cp, err := loadVerificationCheckpoint(f.shared, scope, f.client.CheckpointReference)
	require.NoError(t, err)
	tree := NewSnapshotMap(f.shared, scope, snapshotStake)
	f.shared.Delete(tree.key(cp.Stake.Root.Hash))
	require.ErrorContains(t, Migrate2to3(f.shared, ibc, f.cdc, f.ctx.Time), "referenced page")
	require.Equal(t, v2, private.Get([]byte("clientState")))
	require.Equal(t, v2, f.shared.Get(namespaceKey(f.client.StorageNamespace)))
}

// Version 2 split every leaf after 14 rows. Build its old layout with the
// unchanged page encoder, independently of the version 3 packing thresholds.
func oldTree(t *testing.T, tree *SnapshotMap, rows []snapshotEntry, depth int) SnapshotRoot {
	t.Helper()
	page := &snapshotPage{Depth: byte(depth), Rows: uint64(len(rows))}
	if len(rows) <= 14 {
		page.Entries = rows
	} else {
		page.Children = new([16]snapshotChild)
		for len(rows) > 0 {
			index := snapshotNibble(rows[0].Key, depth)
			n := 1
			for n < len(rows) && snapshotNibble(rows[n].Key, depth) == index {
				n++
			}
			page.Children[index] = snapshotChild(oldTree(t, tree, rows[:n], depth+1))
			rows = rows[n:]
		}
	}
	root, err := tree.save(page)
	require.NoError(t, err)
	return root
}

func TestMigrateFirstCreditTransition(t *testing.T) {
	meter := storetypes.NewInfiniteGasMeter()
	store := gaskv.NewStore(dbadapter.Store{DB: dbm.NewMemDB()}, meter, storetypes.KVGasConfig())
	var cp verificationCheckpoint
	var stakes, credits []snapshotEntry
	credit, err := encodeCredit(big.NewRat(1, 2*MaxStakeEntries))
	require.NoError(t, err)
	var changes []SnapshotChange
	for i := range MaxStakeEntries {
		hash := sha256.Sum256(binary.BigEndian.AppendUint64(nil, uint64(i)))
		changes = append(changes, SnapshotChange{hash[:28], binary.BigEndian.AppendUint64(nil, 1)})
	}
	ordered, err := orderedSnapshotChanges(changes)
	require.NoError(t, err)
	for _, change := range ordered {
		stakes = append(stakes, snapshotEntry(change))
		credits = append(credits, snapshotEntry{change.Key, credit})
	}
	cp.Stake.Total = MaxStakeEntries
	cp.Stake.Root = oldTree(t, NewSnapshotMap(store, cp.Scope, snapshotStake), stakes, 0)
	cp.Credit = oldTree(t, NewSnapshotMap(store, cp.Scope, snapshotCredit), credits, 0)
	session := observationSession{Working: cp, TableRows: MaxStakeEntries, RowsRead: MaxStakeEntries}
	for i := range 3 {
		start := meter.GasConsumed()
		require.NoError(t, advanceObservationCredit(store, &session))
		gas := meter.GasConsumed() - start
		t.Logf("credit step %d used %d store gas", i+1, gas)
		require.LessOrEqual(t, gas, MaxVerificationWorkGas)
	}
	require.True(t, session.CreditReady)
	full, err := encodeCredit(big.NewRat(1, MaxStakeEntries))
	require.NoError(t, err)
	for i := range credits {
		credits[i].Value = full
	}
	root, err := NewSnapshotMap(store, cp.Scope, snapshotCredit).build(credits, 0)
	require.NoError(t, err)
	require.Equal(t, root, session.NextCredit)
}

func TestMigratePendingEpochAllocation(t *testing.T) {
	f := newSnapshotExpiryFixture(t)
	ibc, private := upgradeStores(t, f)
	scope := retentionFixtureScope(t, f)
	cs := f.client
	tree := NewSnapshotMap(f.shared, scope, snapshotStake)
	var rows []snapshotEntry
	for i := range 30 {
		key := make([]byte, 28)
		key[0] = byte(i)
		rows = append(rows, snapshotEntry{key, binary.BigEndian.AppendUint64(nil, 1)})
	}
	legacy := oldTree(t, tree, rows, 0)
	table := stakeSnapshot{Root: legacy, Epoch: cs.CurrentEpoch + 1, Total: 30}
	receipt := &verifiedObservation{Version: VerificationPolicyVersion, Namespace: cs.StorageNamespace, Generation: cs.VerificationGeneration, Scope: scope, Table: table, BaseReference: cs.CheckpointReference, AnchorReference: [32]byte(cs.CheckpointReference), VerifiedAt: 1}
	id, err := saveVerifiedObservation(f.shared, receipt)
	require.NoError(t, err)
	require.NoError(t, retainVerifiedObservation(f.shared, cs, receipt, id[:]))
	key := activatedEpochKey(cs, table.Epoch)
	raw, err := cbor.Encode(activatedEpochTable{Table: table, Receipt: id[:]})
	require.NoError(t, err)
	f.shared.Set(key, raw)
	require.NoError(t, Migrate2to3(f.shared, ibc, f.cdc, f.ctx.Time))
	_, ok := GetClientState(private, f.cdc)
	require.True(t, ok)
	var got activatedEpochTable
	require.NoError(t, decodeBoundedRecord(f.shared.Get(key), &got))
	dense, err := tree.build(rows, 0)
	require.NoError(t, err)
	require.NotEqual(t, legacy, dense)
	require.Equal(t, dense, got.Table.Root)
	saved, err := loadRetainedObservation(f.shared, cs, id[:])
	require.NoError(t, err)
	require.Equal(t, legacy, saved.Table.Root)
}

func TestMigratePendingBootstrap(t *testing.T) {
	client, consensus := compactTrustedFixture(t, 65)
	temp := dbadapter.Store{DB: dbm.NewMemDB()}
	initial, first, steps, err := buildTrustedBootstrap(t, temp, client, consensus)
	require.NoError(t, err)
	shared := dbadapter.Store{DB: dbm.NewMemDB()}
	private := dbadapter.Store{DB: dbm.NewMemDB()}
	ctx := Context{Time: time.Unix(0, int64(consensus.Timestamp)), Height: 1, SelfHeight: NewHostHeight(0, 1), Snapshots: func() (storetypes.KVStore, error) { return shared, nil }}
	cdc := jsonTestCodec{}
	require.NoError(t, initial.Initialize(ctx, cdc, private, first))
	pending, ok := GetClientState(private, cdc)
	require.True(t, ok)
	runObservationStep(t, ctx, cdc, private, pending, steps[0])
	require.True(t, pending.BootstrapPending)
	ibc, upgraded := upgradeStores(t, &compactExpiryFixture{client: pending, private: private, shared: shared, cdc: cdc})
	key := bootstrapProgressKey(pending)
	cursor := shared.Get(key)
	shared.Delete(key)
	require.ErrorContains(t, Migrate2to3(shared, ibc, cdc, ctx.Time), "missing pending bootstrap progress")
	shared.Set(key, cursor)
	require.NoError(t, Migrate2to3(shared, ibc, cdc, ctx.Time))
	require.Equal(t, cursor, shared.Get(key))
	migrated, ok := GetClientState(upgraded, cdc)
	require.True(t, ok)
	for i, step := range steps[1:] {
		raw, err := QueryVerification(ctx, cdc, &QueryVerificationRequest{
			Namespace: migrated.StorageNamespace, Generation: migrated.VerificationGeneration, Kind: uint32(QueryBootstrapProgress),
		})
		require.NoError(t, err)
		var progress struct {
			Sequence             uint32
			NextImportCommitment []byte
		}
		require.NoError(t, json.Unmarshal(raw, &progress))
		require.Equal(t, uint32(i+1), progress.Sequence)
		require.Equal(t, steps[i].ObservationChunk.EvidenceDigest, progress.NextImportCommitment)
		runObservationStep(t, ctx, cdc, upgraded, migrated, step)
	}
	require.False(t, migrated.BootstrapPending)
	require.Equal(t, initial.CheckpointReference, migrated.CheckpointReference)
}

func TestMigrateRequiresNewRecoveryApproval(t *testing.T) {
	_, consensus := compactTrustedFixture(t, 65)
	shared := dbadapter.Store{DB: dbm.NewMemDB()}
	ctx := Context{Time: time.Unix(0, int64(consensus.Timestamp)).Add(time.Hour), Height: 100, SelfHeight: NewHostHeight(0, 100), Snapshots: func() (storetypes.KVStore, error) { return shared, nil }}
	cdc := jsonTestCodec{}
	subject, private := recoveryRetryClient(t, ctx, cdc, 0, 10, 10)
	good, substitute := recoveryRetryClient(t, ctx, cdc, 20, 12, 12)
	subject.UpdateStateOnMisbehaviour(ctx, cdc, private, nil)
	subject, _ = GetClientState(private, cdc)
	require.NoError(t, subject.CheckSubstituteAndUpdateState(ctx, cdc, private, substitute, good))
	require.True(t, shared.Has(recoveryPreparationKey(subject)))
	ibc, upgraded := upgradeStores(t, &compactExpiryFixture{client: subject, private: private, shared: shared, cdc: cdc})
	require.NoError(t, Migrate2to3(shared, ibc, cdc, ctx.Time))
	migrated, ok := GetClientState(upgraded, cdc)
	require.True(t, ok)
	require.False(t, shared.Has(recoveryPreparationKey(migrated)))
	require.Error(t, migrated.ContinueMaintenance(ctx, cdc, upgraded, ObservationContinueRecovery))
	require.Equal(t, Frozen, migrated.Status(ctx, upgraded, cdc))
	require.NoError(t, migrated.CheckSubstituteAndUpdateState(ctx, cdc, upgraded, substitute, good))
}
