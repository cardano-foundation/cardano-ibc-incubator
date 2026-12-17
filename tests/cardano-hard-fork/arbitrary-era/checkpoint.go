package state

import (
	"encoding/binary"
	"fmt"

	storetypes "cosmossdk.io/store/types"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
)

// ActivateRehearsalBlock supplies a synthetic observation for the SimApp test.
// The fictional signer replaces Praos and settlement. The live checkpoint,
// its ancestry and the normal activation and retention paths are real.
func ActivateRehearsalBlock(ctx Context, cdc StateCodec, private storetypes.KVStore, slot uint64, snapshot core.PacketStateSnapshot) error {
	cs, ok := GetClientState(private, cdc)
	if !ok {
		return fmt.Errorf("missing rehearsal client")
	}
	parent, store, err := currentVerificationCheckpoint(ctx, cs)
	if err != nil {
		return err
	}
	if snapshot.Height != parent.Height+1 || slot <= parent.Slot || slot >= cs.CurrentEpochEndSlotExclusive {
		return fmt.Errorf("expected a direct successor in the same epoch")
	}

	next := *parent
	next.Parent = [32]byte(cs.CheckpointReference)
	next.Height, next.Slot = snapshot.Height, slot
	next.Timestamp, err = cs.DeriveTimestampFromSlot(slot)
	if err != nil {
		return err
	}
	next.BlockHash, err = decodeBlockHash(snapshot.BlockHash)
	if err != nil {
		return err
	}
	next.PacketReference, err = createPacketCheckpoint(store, next.Scope, snapshot)
	if err != nil {
		return err
	}
	next.HostRoot = [32]byte(snapshot.HostRoot)
	history := NewSnapshotMap(store, next.Scope, snapshotSettledHistory)
	next.SettledHistory, err = history.Put(parent.SettledHistory, binary.BigEndian.AppendUint64(nil, next.Height), next.BlockHash[:])
	if err != nil {
		return err
	}
	reference, err := saveVerificationCheckpoint(store, &next)
	if err != nil {
		return err
	}
	receipt := &verifiedObservation{
		Version: VerificationPolicyVersion, Namespace: cs.StorageNamespace, Generation: cs.VerificationGeneration,
		Scope: next.Scope, BaseReference: cs.CheckpointReference, AnchorReference: reference,
		AnchorHash: next.BlockHash, AnchorHeight: next.Height, SettledHistory: next.SettledHistory,
		Blocks: 1, VerifiedAt: uint64(ctx.BlockTime().UnixNano()),
	}
	id, err := saveVerifiedObservation(store, receipt)
	if err != nil {
		return err
	}
	if err := retainVerifiedObservation(store, cs, receipt, id[:]); err != nil {
		return err
	}
	session := &observationSession{BaseReference: cs.CheckpointReference, Complete: true, Receipt: id[:]}
	_, err = activateVerifiedObservation(ctx, store, private, cdc, cs, session)
	return err
}
