package state

import (
	"encoding/binary"
	"strings"
	"testing"
	"time"

	"cosmossdk.io/store/dbadapter"
	"cosmossdk.io/store/gaskv"
	storetypes "cosmossdk.io/store/types"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/mithriltest"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

type mithrilRecovery struct {
	ctx     Context
	cdc     StateCodec
	shared  storetypes.KVStore
	network *mithriltest.Network
}

func newMithrilRecovery(t *testing.T) *mithrilRecovery {
	t.Helper()
	_, consensus := compactTrustedFixture(t, 65)
	shared := dbadapter.Store{DB: dbm.NewMemDB()}
	network, err := mithriltest.NewNetwork(100, 200, 300, 400, 500)
	require.NoError(t, err)
	return &mithrilRecovery{
		ctx:     Context{Time: time.Unix(0, int64(consensus.Timestamp)).Add(time.Hour), Height: 100, SelfHeight: NewHostHeight(0, 100), Snapshots: func() (storetypes.KVStore, error) { return shared, nil }},
		cdc:     jsonTestCodec{},
		shared:  shared,
		network: network,
	}
}

// client bootstraps a recovery client with network's certificate.
func (m *mithrilRecovery) client(t *testing.T, network *mithriltest.Network, heightOffset uint64) (*ClientState, storetypes.KVStore) {
	t.Helper()
	return recoveryRetryClientWith(t, m.ctx, m.cdc, network, heightOffset, 10, 10)
}

// unanchored writes back a client state without an anchor. Clients are always
// created anchored, so this simulates a state recovery must still refuse.
func (m *mithrilRecovery) unanchored(t *testing.T, client *ClientState, store storetypes.KVStore) *ClientState {
	t.Helper()
	client.MithrilEpoch, client.MithrilAggregateVerificationKey, client.MithrilProtocolParametersHash = 0, "", ""
	store.Set([]byte("clientState"), m.cdc.EncodeClient(client))
	return client
}

// certify records Mithril's root for the epoch after the client's anchor.
func (m *mithrilRecovery) certify(t *testing.T, client *ClientState, private storetypes.KVStore, root string) *ClientState {
	t.Helper()
	certificate, err := m.network.StakeCertificate(client.MithrilEpoch, m.network, root)
	require.NoError(t, err)
	msg := &MithrilStakeCertificates{Certificates: []string{certificate}}
	require.NoError(t, client.VerifyClientMessage(m.ctx, m.cdc, private, msg))
	require.False(t, client.CheckForMisbehaviour(m.ctx, m.cdc, private, msg))
	require.Empty(t, client.UpdateState(m.ctx, m.cdc, private, msg))
	updated, found := GetClientState(private, m.cdc)
	require.True(t, found)
	return updated
}

func (m *mithrilRecovery) recover(t *testing.T, subject *ClientState, private storetypes.KVStore, substitute *ClientState, substituteStore storetypes.KVStore) (*ClientState, error) {
	t.Helper()
	m.ctx.Time = m.ctx.Time.Add(2 * time.Nanosecond)
	subject.UpdateStateOnMisbehaviour(m.ctx, m.cdc, private, nil)
	subject, _ = GetClientState(private, m.cdc)
	if err := subject.CheckSubstituteAndUpdateState(m.ctx, m.cdc, private, substituteStore, substitute); err != nil {
		return nil, err
	}
	recovered, found := GetClientState(private, m.cdc)
	require.True(t, found)
	require.Equal(t, Active, recovered.Status(m.ctx, private, m.cdc))
	return recovered, nil
}

func root(label string) string { return strings.Repeat(label, 32) }

// A substitute with more certificate progress hands over its anchor and the
// roots of the epochs after its checkpoint. The subject's roots stay with its
// old generation, and certificate ingestion continues from the new anchor.
func TestRecoveryAdoptsTheSubstitutesMithrilCertification(t *testing.T) {
	m := newMithrilRecovery(t)
	subject, private := m.client(t, m.network, 0)
	substitute, substituteStore := m.client(t, m.network, 10)
	epoch := subject.CurrentEpoch
	subject = m.certify(t, subject, private, root("a1"))
	substitute = m.certify(t, substitute, substituteStore, root("a1"))
	substitute = m.certify(t, substitute, substituteStore, root("a2"))
	require.Equal(t, epoch+2, substitute.MithrilEpoch)

	recovered, err := m.recover(t, subject, private, substitute, substituteStore)
	require.NoError(t, err)
	require.Equal(t, subject.VerificationGeneration+1, recovered.VerificationGeneration)
	require.Equal(t, substitute.MithrilEpoch, recovered.MithrilEpoch)
	require.Equal(t, substitute.MithrilAggregateVerificationKey, recovered.MithrilAggregateVerificationKey)
	for offset, expected := range []string{root("a1"), root("a2")} {
		certified, err := requireCertifiedStake(private, recovered.VerificationGeneration, epoch+uint64(offset)+1, expected)
		require.NoError(t, err)
		require.True(t, certified, "certified epoch %d survives recovery", epoch+uint64(offset)+1)
	}
	require.Equal(t, root("a1"), string(private.Get(mithrilStakeRootKey(subject.VerificationGeneration, epoch+1))), "old generation records are not deleted")

	recovered = m.certify(t, recovered, private, root("a3"))
	require.Equal(t, epoch+3, recovered.MithrilEpoch)
	certified, err := requireCertifiedStake(private, recovered.VerificationGeneration, epoch+3, root("a3"))
	require.NoError(t, err)
	require.True(t, certified)
}

// A substitute behind the subject's certificate progress hands over its
// earlier anchor. The subject's later root needs its certificate again.
func TestRecoveryFromASubstituteWithLessCertificateProgress(t *testing.T) {
	m := newMithrilRecovery(t)
	subject, private := m.client(t, m.network, 0)
	substitute, substituteStore := m.client(t, m.network, 10)
	epoch := subject.CurrentEpoch
	subject = m.certify(t, subject, private, root("a1"))
	subject = m.certify(t, subject, private, root("a2"))
	substitute = m.certify(t, substitute, substituteStore, root("a1"))

	recovered, err := m.recover(t, subject, private, substitute, substituteStore)
	require.NoError(t, err)
	require.Equal(t, epoch+1, recovered.MithrilEpoch)
	certified, err := requireCertifiedStake(private, recovered.VerificationGeneration, epoch+2, root("a2"))
	require.ErrorIs(t, err, ErrEpochContextPending)
	require.False(t, certified, "a root beyond the adopted anchor is not trusted without its certificate")

	recovered = m.certify(t, recovered, private, root("a2"))
	certified, err = requireCertifiedStake(private, recovered.VerificationGeneration, epoch+2, root("a2"))
	require.NoError(t, err)
	require.True(t, certified)
}

func TestRecoveryRejectsConflictingCertifiedStake(t *testing.T) {
	m := newMithrilRecovery(t)
	subject, private := m.client(t, m.network, 0)
	substitute, substituteStore := m.client(t, m.network, 10)
	subject = m.certify(t, subject, private, root("a1"))
	substitute = m.certify(t, substitute, substituteStore, root("b1"))
	_, err := m.recover(t, subject, private, substitute, substituteStore)
	require.ErrorContains(t, err, "certified different epoch")
}

// Recovery cannot add or drop Mithril-certified stake, or switch to another
// Mithril network at the same epoch.
func TestRecoveryKeepsTheMithrilTrustConfiguration(t *testing.T) {
	m := newMithrilRecovery(t)
	other, err := mithriltest.NewNetwork(1000, 2000, 3000)
	require.NoError(t, err)
	for _, test := range []struct {
		name                                    string
		substituteNetwork                       *mithriltest.Network
		unanchoredSubject, unanchoredSubstitute bool
		message                                 string
	}{
		{"anchored to unanchored", m.network, false, true, "substitute"},
		{"unanchored to anchored", m.network, true, false, "substitute"},
		{"another Mithril network", other, false, false, "different Mithril anchors"},
	} {
		t.Run(test.name, func(t *testing.T) {
			subject, private := m.client(t, m.network, 0)
			substitute, substituteStore := m.client(t, test.substituteNetwork, 10)
			if test.unanchoredSubject {
				subject = m.unanchored(t, subject, private)
			}
			if test.unanchoredSubstitute {
				substitute = m.unanchored(t, substitute, substituteStore)
			}
			if test.unanchoredSubject || test.unanchoredSubstitute {
				if test.unanchoredSubject {
					require.Error(t, subject.Validate())
				} else {
					require.Error(t, substitute.Validate())
				}
				return
			}
			_, err := m.recover(t, subject, private, substitute, substituteStore)
			require.ErrorContains(t, err, test.message)
			frozen, _ := GetClientState(private, m.cdc)
			require.Equal(t, subject.VerificationGeneration, frozen.VerificationGeneration)
		})
	}
}

// A recovered client keeps the substitute's certified next epoch, so its
// rollover activates without a response window.
func TestRecoveredClientRollsOverOnCarriedCertification(t *testing.T) {
	fixture := boundaryFixture(t)
	fixture.Client.TrustingPeriod = 7 * 24 * time.Hour
	table := fixture.Header.NewEpochContext
	network, err := mithriltest.NewNetwork(100, 200, 300, 400, 500)
	require.NoError(t, err)
	shared := dbadapter.Store{DB: dbm.NewMemDB()}
	ctx := Context{Time: time.Unix(0, int64(fixture.Header.DescendantBlocks[len(fixture.Header.DescendantBlocks)-1].Timestamp)).Add(time.Hour), Height: 1, SelfHeight: NewHostHeight(0, 1), Snapshots: func() (storetypes.KVStore, error) { return shared, nil }}
	cdc := jsonTestCodec{}
	m := &mithrilRecovery{ctx: ctx, cdc: cdc, shared: shared, network: network}

	// The subject trusted an earlier checkpoint of the same chain.
	earlier := *fixture.Client
	earlierConsensus := *fixture.Consensus
	height := NewHeight(0, fixture.Client.LatestHeight.RevisionHeight-10)
	earlier.LatestHeight = height
	setTestCheckpoint(t, &earlier, height, testBlockHash("mithril-recovery-subject"), earlier.CurrentEpoch, earlier.LatestCheckpointSlot-10)
	earlierConsensus.Timestamp = earlier.LatestCheckpointTimestamp
	earlierConsensus.AcceptedBlockHash = earlier.LatestCheckpointBlockHash
	setTestPacketSnapshot(t, &earlierConsensus, height.RevisionHeight)
	private := dbadapter.Store{DB: dbm.NewMemDB()}
	subject, _, err := InitializeFromTrustedCheckpoint(ctx, cdc, private, &earlier, &earlierConsensus, anchorToLocalMithril(t, &earlier, network))
	require.NoError(t, err)

	substituteStore := dbadapter.Store{DB: dbm.NewMemDB()}
	substitute, _, err := InitializeFromTrustedCheckpoint(ctx, cdc, substituteStore, fixture.Client, fixture.Consensus, anchorToLocalMithril(t, fixture.Client, network))
	require.NoError(t, err)
	substitute = m.certify(t, substitute, substituteStore, tableRoot(t, table))
	require.Equal(t, table.Epoch, substitute.MithrilEpoch)

	recovered, err := m.recover(t, subject, private, substitute, substituteStore)
	require.NoError(t, err)
	// Recovery only needs its commitment cutoff. It starts no stake window.
	ctx.Time = m.ctx.Time.Add(2 * time.Nanosecond)
	a := &anchoredClient{ctx: ctx, cdc: cdc, private: private, shared: shared, client: recovered, fixture: fixture, network: network, table: table, base: append([]byte(nil), recovered.CheckpointReference...)}
	a.stage(t)
	proposedAt := a.ctx.Time
	require.NoError(t, a.activateAt(t, proposedAt))
	require.Equal(t, uint64(proposedAt.UnixNano()), a.client.epochChallenge(table.Epoch).UsableAfterUnixNs)
	require.NoError(t, a.activateAt(t, proposedAt.Add(time.Second)))
	require.NotEqual(t, a.base, a.client.CheckpointReference)
}

// A recovered client inherits the substitute's accepted roots, so a late
// certificate can still disprove a table the replacement's history relies on.
func TestRecoveryRejectsUncertifiedHistory(t *testing.T) {
	m := newMithrilRecovery(t)
	subject, private := m.client(t, m.network, 0)
	substitute, substituteStore := m.client(t, m.network, 10)
	substituteStore.Set(acceptedStakeRootKey(substitute.VerificationGeneration, substitute.CurrentEpoch+1), []byte(root("ab")))
	_, err := m.recover(t, subject, private, substitute, substituteStore)
	require.ErrorIs(t, err, ErrEpochContextPending)
}

func TestRecoveryActivationWith5000PoolsFitsOneOperation(t *testing.T) {
	var gas [2]uint64
	for i, name := range []string{"identical roots", "distinct roots"} {
		t.Run(name, func(t *testing.T) {
			client, consensus := compactTrustedFixture(t, 5000)
			shared := dbadapter.Store{DB: dbm.NewMemDB()}
			private := dbadapter.Store{DB: dbm.NewMemDB()}
			subStore := dbadapter.Store{DB: dbm.NewMemDB()}
			ctx := bootstrapContext(consensus, shared)
			cdc := jsonTestCodec{}
			// Leave a full counter batch for the final recovery transaction.
			for _, row := range client.EpochStakeDistribution[:recoveryCounterRowsPerStep] {
				key, err := poolKey(row.PoolId)
				require.NoError(t, err)
				client.LatestCheckpointOperationalCertificateCounters = append(client.LatestCheckpointOperationalCertificateCounters,
					&OperationalCertificateCounter{PoolId: key, SequenceNumber: 1})
			}
			subject, _, err := initializeTrusted(t, ctx, cdc, private, client, consensus)
			require.NoError(t, err)
			client.LatestCheckpointOperationalCertificateCounters[0].SequenceNumber++
			sub, _, err := initializeTrusted(t, ctx, cdc, subStore, client, consensus)
			require.NoError(t, err)

			sub = advanceRecoveryCheckpoint(t, ctx, cdc, shared, subStore, sub, client.EpochStakeDistribution[0], i == 1)
			ctx.Time = time.Unix(0, int64(sub.LatestCheckpointTimestamp)).Add(time.Hour)

			subject.UpdateStateOnMisbehaviour(ctx, cdc, private, nil)
			subject, _ = GetClientState(private, cdc)
			require.NoError(t, subject.CheckSubstituteAndUpdateState(ctx, cdc, private, subStore, sub))
			pending := pendingRecovery(t, shared, subject)
			require.EqualValues(t, 5000, pending.ProofCheckpoint.Stake.Root.Rows)
			require.Equal(t, i == 0, pending.Checkpoint.Stake.Root == pending.ProofCheckpoint.Stake.Root)

			meter := storetypes.NewGasMeter(MaxOperationGas)
			meteredShared := gaskv.NewStore(shared, meter, storetypes.KVGasConfig())
			meteredPrivate := gaskv.NewStore(private, meter, storetypes.KVGasConfig())
			ctx.Snapshots = func() (storetypes.KVStore, error) { return meteredShared, nil }
			ctx.ConsumeGas, ctx.GasConsumed = meter.ConsumeGas, meter.GasConsumed
			require.NoError(t, subject.ContinueMaintenance(ctx, cdc, meteredPrivate, ObservationContinueRecovery))
			gas[i] = meter.GasConsumed()
			require.Less(t, gas[i], MaxVerificationWorkGas)
			require.Equal(t, Active, subject.Status(ctx, private, cdc))
			require.Equal(t, sub.CheckpointReference, subject.CheckpointReference)
			require.False(t, shared.Has(recoveryPreparationKey(subject)))
			t.Logf("activation used %d gas", gas[i])
		})
	}
	// A second full table walk would bring both cases to nearly the same gas.
	require.Less(t, gas[0], gas[1]*3/4)
}

func advanceRecoveryCheckpoint(t *testing.T, ctx Context, cdc StateCodec, shared, subStore storetypes.KVStore, sub *ClientState, row *StakeDistributionEntry, changeStake bool) *ClientState {
	t.Helper()
	// Keep the bootstrap checkpoint as the substitute's last proof, then
	// install a checkpoint-only observation in the following epoch.
	checkpoint, _, err := currentVerificationCheckpoint(ctx, sub)
	require.NoError(t, err)
	checkpoint.Parent = [32]byte(sub.CheckpointReference)
	checkpoint.BlockHash = mustBlockHash(testBlockHash("recovery next epoch"))
	checkpoint.Height++
	checkpoint.Epoch++
	checkpoint.Slot = sub.CurrentEpochEndSlotExclusive
	checkpoint.Timestamp, err = sub.DeriveTimestampFromSlot(checkpoint.Slot)
	require.NoError(t, err)
	checkpoint.Stake.Epoch = checkpoint.Epoch
	if changeStake {
		key, err := poolKey(row.PoolId)
		require.NoError(t, err)
		checkpoint.Stake.Root, err = NewSnapshotMap(shared, checkpoint.Scope, snapshotStake).Put(checkpoint.Stake.Root, key, binary.BigEndian.AppendUint64(nil, row.Stake+1))
		require.NoError(t, err)
		checkpoint.Stake.Total++
	}
	require.EqualValues(t, 5000, checkpoint.Stake.Root.Rows)
	root, err := stakeTableMithrilRoot(shared, checkpoint.Scope, checkpoint.Stake.Root)
	require.NoError(t, err)
	m := mithrilRecovery{ctx: ctx, cdc: cdc, network: testMithril(t)}
	sub = m.certify(t, sub, subStore, root)
	ref, err := saveVerificationCheckpoint(shared, checkpoint)
	require.NoError(t, err)
	id, err := saveVerifiedObservation(shared, &verifiedObservation{
		Version: VerificationPolicyVersion, Namespace: sub.StorageNamespace, Generation: sub.VerificationGeneration,
		Scope: checkpoint.Scope, BaseReference: sub.CheckpointReference, AnchorReference: ref,
		AnchorHeight: checkpoint.Height, AnchorHash: checkpoint.BlockHash, IsCheckpoint: true, VerifiedAt: checkpoint.Timestamp,
	})
	require.NoError(t, err)
	_, err = activateVerifiedObservation(ctx, shared, subStore, cdc, sub, &observationSession{BaseReference: sub.CheckpointReference, Complete: true, Receipt: id[:]})
	require.NoError(t, err)
	return sub
}
