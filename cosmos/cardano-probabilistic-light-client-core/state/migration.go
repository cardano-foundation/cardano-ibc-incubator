package state

import (
	"bytes"
	"errors"
	"fmt"
	"time"

	"cosmossdk.io/store/cachekv"
	"cosmossdk.io/store/prefix"
	storetypes "cosmossdk.io/store/types"
	"github.com/blinklabs-io/gouroboros/cbor"
)

// Migrate2to3 runs only during the host upgrade. Existing pages remain valid
// under the same scope. The next epoch builds both dense tables from scratch.
// Stage both stores until every client has passed the snapshot restore checks.
func Migrate2to3(shared, ibc storetypes.KVStore, cdc StateCodec, now time.Time) error {
	if len(ibc.Get([]byte("nextClientSequence"))) != 8 {
		return errors.New("Cardano migration requires the initialized IBC store")
	}
	snapshots := cachekv.NewStore(shared)
	clients := cachekv.NewStore(ibc)
	// Read immutable pages directly so the write cache does not retain a
	// copy of every historical page until the end of the upgrade.
	checks := newSnapshotChecks(shared)
	err := forEachCardanoClient(ibc, func(path []byte) error {
		private := prefix.NewStore(clients, path)
		raw := private.Get([]byte("clientState"))
		cs, err := decodeMigrationClient(cdc, raw)
		if err != nil {
			return err
		}
		// Pre-snapshot clients already fail validation. Never turn their
		// inline state into a trusted checkpoint or remove an IBC route.
		if cs.StorageVersion == 0 && len(cs.StorageNamespace) == 0 && cs.VerificationGeneration == 0 {
			return nil
		}
		if cs.StorageVersion != 2 {
			return fmt.Errorf("expected storage version 2, got %d", cs.StorageVersion)
		}
		if !bytes.Equal(raw, snapshots.Get(namespaceKey(cs.StorageNamespace))) {
			return errors.New("Cardano client and snapshot namespace disagree")
		}
		cs.StorageVersion = StorageVersion
		if err := cs.Validate(); err != nil {
			return err
		}
		encoded := cdc.EncodeClient(cs)
		if len(encoded) > MaxClientBytes {
			return errors.New("migrated Cardano client exceeds its size limit")
		}
		private.Set([]byte("clientState"), encoded)
		snapshots.Set(namespaceKey(cs.StorageNamespace), encoded)
		if err := checks.checkReferences(private, cdc, cs, now); err != nil {
			return err
		}
		scope, err := verificationScope(cs)
		if err != nil {
			return err
		}
		if err := cs.migrateEpochProposal(snapshots, scope); err != nil {
			return err
		}
		// Recovery authorization pinned a version 2 substitute. Keep the
		// subject frozen until governance approves a new recovery.
		if snapshots.Has(recoveryPreparationKey(cs)) {
			if err := cs.releaseRecovery(snapshots, scope); err != nil {
				return err
			}
		}
		return cs.discardOldSessions(shared, snapshots, scope)
	})
	if err != nil {
		return err
	}
	snapshots.Write()
	clients.Write()
	return nil
}

// The SDK adapter uses MustUnmarshalClientState. Convert codec failures
// into an upgrade error that identifies the client whose bytes are invalid.
func decodeMigrationClient(cdc StateCodec, raw []byte) (cs *ClientState, err error) {
	defer func() {
		if cause := recover(); cause != nil {
			err = fmt.Errorf("invalid stored Cardano client: %v", cause)
		}
	}()
	return cdc.DecodeClient(raw), nil
}

// A proposal may precede the first checkpoint in its epoch. Future uploads
// must still match that exact allocation. Repack only its comparison root,
// leaving the original receipt and its page pins intact.
func (cs *ClientState) migrateEpochProposal(shared storetypes.KVStore, scope [32]byte) error {
	key := activatedEpochKey(cs, cs.CurrentEpoch+1)
	raw := shared.Get(key)
	if raw == nil {
		return nil
	}
	if len(raw) > MaxClientBytes {
		return errors.New("oversized pending epoch allocation")
	}
	var proposal activatedEpochTable
	if err := decodeBoundedRecord(raw, &proposal); err != nil {
		return err
	}
	receipt, err := loadRetainedObservation(shared, cs, proposal.Receipt)
	if err != nil {
		return err
	}
	if proposal.Table != receipt.Table || proposal.Table.Epoch != cs.CurrentEpoch+1 ||
		proposal.MithrilRoot != receipt.TableMithrilRoot || !bytes.Equal(proposal.Nonce, receipt.TableNonce) ||
		proposal.Table.Root.Rows == 0 || proposal.Table.Root.Rows > MaxStakeEntries {
		return errors.New("pending epoch allocation disagrees with its receipt")
	}
	// Only the hash is compared at activation. The relayer must still
	// supply the complete table and satisfy all certificate checks.
	tree := NewSnapshotMap(cachekv.NewStore(shared), scope, snapshotStake)
	rows, err := tree.entries(proposal.Table.Root, 0)
	if err != nil {
		return err
	}
	proposal.Table.Root, err = tree.build(rows, 0)
	if err != nil {
		return err
	}
	encoded, err := cbor.Encode(proposal)
	if err != nil {
		return err
	}
	shared.Set(key, encoded)
	return nil
}

// In-flight observation transcripts commit to the old batch boundaries.
// Release the temporary owners so a relayer can start again. Retained
// receipts, proposals and IBC packet commitments have independent owners.
func (cs *ClientState) discardOldSessions(source, staged storetypes.KVStore, scope [32]byte) (err error) {
	start := observationSessionKey(cs.StorageNamespace, cs.VerificationGeneration, nil)
	it := storetypes.KVStorePrefixIterator(source, start)
	defer func() { err = errors.Join(err, it.Close()) }()
	for ; it.Valid(); it.Next() {
		id := it.Key()[len(start):]
		if len(id) != 32 {
			return errors.New("invalid observation session key")
		}
		if err := releaseObservationSession(staged, cs, id, scope); err != nil {
			return err
		}
		staged.Delete(bytes.Clone(it.Key()))
		staged.Delete(retentionKey(cs, RetainSession, id))
	}
	if status := it.Error(); status != nil && !ambiguousIteratorEnd(status) {
		return status
	}
	return nil
}
