package state

import (
	"bytes"
	storetypes "cosmossdk.io/store/types"
	"encoding/binary"
	"fmt"

	errorsmod "cosmossdk.io/errors"
)

func (cs ClientState) epochChallenge(epoch uint64) *EpochContextChallenge {
	for _, challenge := range cs.EpochContextChallenges {
		if challenge != nil && challenge.Epoch == epoch {
			return challenge
		}
	}
	return nil
}

func (cs ClientState) verifyEpochUsable(ctx Context, private storetypes.KVStore, epoch uint64) error {
	if cs.StorageVersion != StorageVersion {
		return fmt.Errorf("unsupported client storage format %d", cs.StorageVersion)
	}
	if cs.FrozenHeight != nil && !cs.FrozenHeight.IsZero() {
		return errorsmod.Wrap(ErrIBCClientFrozen, "epoch roots cannot be used after a challenge freeze")
	}
	if cs.BootstrapPending {
		return errorsmod.Wrap(ErrEpochContextPending, "trusted bootstrap has not completed")
	}
	if len(private.Get(mithrilStakeRootKey(cs.VerificationGeneration, epoch))) == 0 {
		return errorsmod.Wrapf(ErrEpochContextPending, "epoch %d is waiting for Mithril-certified stake", epoch)
	}
	return requireCertifiedHistory(private, cs.VerificationGeneration)
}

func requireCertifiedHistory(private storetypes.KVStore, generation uint64) error {
	// Old binaries could accept uncertified tables. None of that history may
	// authorize proofs after this upgrade until its certificates are verified.
	prefix := binary.BigEndian.AppendUint64(bytes.Clone(acceptedStakeRootPrefix), generation)
	iterator := storetypes.KVStorePrefixIterator(private, prefix)
	defer iterator.Close()
	if iterator.Valid() {
		return errorsmod.Wrap(ErrEpochContextPending, "previously accepted stake requires Mithril certification")
	}
	return nil
}

func (cs ClientState) VerifyEpochUsable(ctx Context, private storetypes.KVStore, epoch uint64) error {
	return cs.verifyEpochUsable(ctx, private, epoch)
}
