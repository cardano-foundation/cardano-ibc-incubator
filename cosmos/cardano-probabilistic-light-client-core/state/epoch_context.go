package state

import (
	"bytes"
	"math/big"
	"slices"
	"strings"

	errorsmod "cosmossdk.io/errors"
	storetypes "cosmossdk.io/store/types"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/deterministic"
)

func cloneEpochContext(ctx *EpochContext) *EpochContext {
	if ctx == nil {
		return nil
	}

	cloned := &EpochContext{
		Epoch:                 ctx.Epoch,
		EpochNonce:            bytes.Clone(ctx.EpochNonce),
		SlotsPerKesPeriod:     ctx.SlotsPerKesPeriod,
		EpochStartSlot:        ctx.EpochStartSlot,
		EpochEndSlotExclusive: ctx.EpochEndSlotExclusive,
	}
	if len(ctx.StakeDistribution) > 0 {
		cloned.StakeDistribution = make([]*StakeDistributionEntry, 0, len(ctx.StakeDistribution))
		for _, entry := range ctx.StakeDistribution {
			if entry == nil {
				continue
			}
			cloned.StakeDistribution = append(cloned.StakeDistribution, &StakeDistributionEntry{
				PoolId:                   entry.PoolId,
				Stake:                    entry.Stake,
				VrfKeyHash:               bytes.Clone(entry.VrfKeyHash),
				FirstRegistrationSlot:    entry.FirstRegistrationSlot,
				RelativeStakeNumerator:   entry.RelativeStakeNumerator,
				RelativeStakeDenominator: entry.RelativeStakeDenominator,
			})
		}
	}
	return cloned
}

func cloneEpochContexts(contexts []*EpochContext) []*EpochContext {
	cloned := make([]*EpochContext, 0, len(contexts))
	for _, ctx := range contexts {
		if ctx == nil {
			continue
		}
		cloned = append(cloned, cloneEpochContext(ctx))
	}
	return cloned
}

func cloneStakeDistributionEntries(entries []*StakeDistributionEntry) []*StakeDistributionEntry {
	cloned := make([]*StakeDistributionEntry, 0, len(entries))
	for _, entry := range entries {
		if entry == nil {
			continue
		}
		cloned = append(cloned, &StakeDistributionEntry{
			PoolId:                   entry.PoolId,
			Stake:                    entry.Stake,
			VrfKeyHash:               bytes.Clone(entry.VrfKeyHash),
			FirstRegistrationSlot:    entry.FirstRegistrationSlot,
			RelativeStakeNumerator:   entry.RelativeStakeNumerator,
			RelativeStakeDenominator: entry.RelativeStakeDenominator,
		})
	}
	return cloned
}

func validateEpochContext(ctx *EpochContext) error {
	if ctx == nil {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch context must not be nil")
	}
	if len(ctx.StakeDistribution) > MaxStakeEntries {
		return errorsmod.Wrap(ErrInvalidCurrentEpoch, "stake table exceeds the challenge capacity bound")
	}
	if len(ctx.StakeDistribution) == 0 {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d stake distribution must not be empty", ctx.Epoch)
	}
	if len(ctx.EpochNonce) != 32 {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d nonce must be 32 bytes", ctx.Epoch)
	}
	if ctx.SlotsPerKesPeriod == 0 {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d slots per KES period must be greater than zero", ctx.Epoch)
	}
	if ctx.EpochEndSlotExclusive <= ctx.EpochStartSlot {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d slot bounds must be increasing", ctx.Epoch)
	}

	totalStake := uint64(0)
	totalRelativeStake := new(big.Rat)
	seenPools := make(map[string]struct{}, len(ctx.StakeDistribution))
	for _, entry := range ctx.StakeDistribution {
		if entry == nil {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d stake distribution entry must not be nil", ctx.Epoch)
		}
		if strings.TrimSpace(entry.PoolId) == "" {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d stake distribution pool id must not be empty", ctx.Epoch)
		}
		if len(entry.VrfKeyHash) != 32 {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d vrf_key_hash for pool %s must be 32 bytes", ctx.Epoch, entry.PoolId)
		}
		if entry.RelativeStakeNumerator == 0 {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d relative stake numerator for pool %s must be greater than zero", ctx.Epoch, entry.PoolId)
		}
		if entry.RelativeStakeDenominator == 0 {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d relative stake denominator for pool %s must be greater than zero", ctx.Epoch, entry.PoolId)
		}
		if entry.RelativeStakeNumerator > entry.RelativeStakeDenominator {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d relative stake for pool %s must not exceed one", ctx.Epoch, entry.PoolId)
		}
		poolKey := strings.ToLower(entry.PoolId)
		if _, exists := seenPools[poolKey]; exists {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "duplicate epoch %d stake distribution pool id %s", ctx.Epoch, entry.PoolId)
		}
		seenPools[poolKey] = struct{}{}
		if ^uint64(0)-totalStake < entry.Stake {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d stake distribution total overflows uint64", ctx.Epoch)
		}
		totalStake += entry.Stake
		totalRelativeStake.Add(totalRelativeStake, new(big.Rat).SetFrac(
			new(big.Int).SetUint64(entry.RelativeStakeNumerator),
			new(big.Int).SetUint64(entry.RelativeStakeDenominator),
		))
	}
	if totalStake == 0 {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d stake distribution must have positive total stake", ctx.Epoch)
	}
	if totalRelativeStake.Cmp(big.NewRat(1, 1)) != 0 {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d relative stake fractions must sum to one", ctx.Epoch)
	}
	// The amounts and fractions must describe the same distribution. This
	// checks consistency of supplied data, not its agreement with Cardano's ledger.
	// Exact rational comparison avoids rounding and uint64 multiplication overflow.
	totalStakeInt := new(big.Int).SetUint64(totalStake)
	for _, entry := range ctx.StakeDistribution {
		suppliedFraction := new(big.Rat).SetFrac(
			new(big.Int).SetUint64(entry.RelativeStakeNumerator),
			new(big.Int).SetUint64(entry.RelativeStakeDenominator),
		)
		expectedFraction := new(big.Rat).SetFrac(new(big.Int).SetUint64(entry.Stake), totalStakeInt)
		if suppliedFraction.Cmp(expectedFraction) != 0 {
			return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "epoch %d relative stake for pool %s must match stake divided by total stake", ctx.Epoch, entry.PoolId)
		}
	}

	return nil
}

func normalizeEpochContexts(contexts []*EpochContext) ([]*EpochContext, error) {
	contextByEpoch := make(map[uint64]*EpochContext, len(contexts))
	for _, ctx := range contexts {
		if ctx == nil {
			continue
		}
		if err := validateEpochContext(ctx); err != nil {
			return nil, err
		}
		if existing := contextByEpoch[ctx.Epoch]; existing != nil && !epochContextsEqual(existing, ctx) {
			return nil, errorsmod.Wrapf(ErrInvalidCurrentEpoch, "conflicting epoch context for epoch %d", ctx.Epoch)
		}
		contextByEpoch[ctx.Epoch] = cloneEpochContext(ctx)
	}

	epochs := make([]uint64, 0, len(contextByEpoch))
	for _, epoch := range deterministic.SortedKeys(contextByEpoch) {
		epochs = append(epochs, epoch)
	}
	slices.Sort(epochs)

	normalized := make([]*EpochContext, 0, len(epochs))
	for _, epoch := range epochs {
		normalized = append(normalized, contextByEpoch[epoch])
	}
	return normalized, nil
}

func (cs ClientState) normalizedEpochContexts() ([]*EpochContext, error) {
	contexts, err := normalizeEpochContexts(cs.EpochContexts)
	if err != nil {
		return nil, err
	}
	if err := cs.validateEpochContextParameters(contexts); err != nil {
		return nil, err
	}
	return contexts, nil
}

// validateEpochContextParameters compares supplied bounds and KES periods with
// the client's established configuration. It does not authenticate the stake
// table. The supplied epoch is checked against the signed header slot and the
// supplied nonce against running checkpoint state in authenticateProbabilisticBlock.
func (cs ClientState) validateEpochContextParameters(contexts []*EpochContext) error {
	if cs.SlotsPerKesPeriod == 0 {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "client slots per KES period must be greater than zero")
	}
	if _, err := cs.epochLength(); err != nil {
		return err
	}
	for _, ctx := range contexts {
		if ctx == nil {
			continue
		}
		if ctx.SlotsPerKesPeriod != cs.SlotsPerKesPeriod {
			return errorsmod.Wrapf(
				ErrInvalidCurrentEpoch,
				"epoch %d slots per KES period %d must match immutable client value %d",
				ctx.Epoch,
				ctx.SlotsPerKesPeriod,
				cs.SlotsPerKesPeriod,
			)
		}
		start, end, err := cs.epochSlotBounds(ctx.Epoch)
		if err != nil {
			return err
		}
		if ctx.EpochStartSlot != start || ctx.EpochEndSlotExclusive != end {
			return errorsmod.Wrapf(
				ErrInvalidCurrentEpoch,
				"epoch %d slot bounds [%d, %d) must match stored schedule [%d, %d)",
				ctx.Epoch, ctx.EpochStartSlot, ctx.EpochEndSlotExclusive, start, end,
			)
		}
	}
	return nil
}

func mergeEpochContexts(base []*EpochContext, candidate *EpochContext) ([]*EpochContext, error) {
	contexts, err := normalizeEpochContexts(base)
	if err != nil {
		return nil, err
	}
	if candidate == nil {
		return contexts, nil
	}
	if err := validateEpochContext(candidate); err != nil {
		return nil, err
	}

	// Verification uses the supplied stake table so competing same-epoch stake
	// claims can authenticate competing block histories during a challenge.
	// A table disagreement alone is not evidence of consensus misbehaviour.
	// Nonce, schedule and KES mismatches reject the update before that step.
	for i, ctx := range contexts {
		if ctx != nil && ctx.Epoch == candidate.Epoch {
			contexts[i] = cloneEpochContext(candidate)
			return contexts, nil
		}
	}

	contexts = append(contexts, cloneEpochContext(candidate))
	return normalizeEpochContexts(contexts)
}

func epochContextByEpoch(contexts []*EpochContext, epoch uint64) *EpochContext {
	for _, ctx := range contexts {
		if ctx != nil && ctx.Epoch == epoch {
			return ctx
		}
	}
	return nil
}

func epochContextsEqual(left, right *EpochContext) bool {
	if left == nil || right == nil {
		return left == right
	}
	if left.Epoch != right.Epoch ||
		left.SlotsPerKesPeriod != right.SlotsPerKesPeriod ||
		left.EpochStartSlot != right.EpochStartSlot ||
		left.EpochEndSlotExclusive != right.EpochEndSlotExclusive ||
		!bytes.Equal(left.EpochNonce, right.EpochNonce) ||
		len(left.StakeDistribution) != len(right.StakeDistribution) {
		return false
	}

	rightByPool := make(map[string]*StakeDistributionEntry, len(right.StakeDistribution))
	for _, entry := range right.StakeDistribution {
		if entry == nil {
			return false
		}
		rightByPool[strings.ToLower(entry.PoolId)] = entry
	}

	for _, leftEntry := range left.StakeDistribution {
		if leftEntry == nil {
			return false
		}
		rightEntry := rightByPool[strings.ToLower(leftEntry.PoolId)]
		if rightEntry == nil ||
			leftEntry.Stake != rightEntry.Stake ||
			leftEntry.FirstRegistrationSlot != rightEntry.FirstRegistrationSlot ||
			leftEntry.RelativeStakeNumerator != rightEntry.RelativeStakeNumerator ||
			leftEntry.RelativeStakeDenominator != rightEntry.RelativeStakeDenominator ||
			!bytes.Equal(leftEntry.VrfKeyHash, rightEntry.VrfKeyHash) {
			return false
		}
	}
	return true
}

func syncCurrentEpochFields(cs *ClientState, contexts []*EpochContext, currentEpoch uint64) error {
	currentCtx := epochContextByEpoch(contexts, currentEpoch)
	if currentCtx == nil {
		return errorsmod.Wrapf(ErrInvalidCurrentEpoch, "missing epoch context for current epoch %d", currentEpoch)
	}
	if err := cs.validateEpochContextParameters(contexts); err != nil {
		return err
	}
	start, end, err := cs.epochSlotBounds(currentEpoch)
	if err != nil {
		return err
	}

	cs.CurrentEpoch = currentEpoch
	cs.EpochContexts = cloneEpochContexts(contexts)
	cs.EpochStakeDistribution = cloneStakeDistributionEntries(currentCtx.StakeDistribution)
	cs.EpochNonce = bytes.Clone(currentCtx.EpochNonce)
	cs.CurrentEpochStartSlot = start
	cs.CurrentEpochEndSlotExclusive = end
	return nil
}

func collectReferencedConsensusEpochs(clientStore storetypes.KVStore, cdc StateCodec) map[uint64]struct{} {
	referencedEpochs := make(map[uint64]struct{})
	IterateConsensusStateAscending(clientStore, func(height HeightValue) bool {
		if height == nil {
			return false
		}
		consensusState, found := GetConsensusState(clientStore, cdc, height)
		if found {
			referencedEpochs[consensusState.AcceptedEpoch] = struct{}{}
		}
		return false
	})
	return referencedEpochs
}

func retainEpochContexts(contexts []*EpochContext, keep map[uint64]struct{}) []*EpochContext {
	retained := make([]*EpochContext, 0, len(contexts))
	for _, ctx := range contexts {
		if ctx == nil {
			continue
		}
		if _, found := keep[ctx.Epoch]; found {
			retained = append(retained, cloneEpochContext(ctx))
		}
	}
	return retained
}

// Fractions are validated separately against the amounts. Their reduced or
// unreduced representation does not change an established stake allocation.
func epochStakeAllocationsEqual(a, b *EpochContext) bool {
	if a == nil || b == nil || a.Epoch != b.Epoch || len(a.StakeDistribution) != len(b.StakeDistribution) {
		return false
	}
	amounts := make(map[string]uint64, len(a.StakeDistribution))
	for _, entry := range a.StakeDistribution {
		if entry == nil {
			return false
		}
		amounts[strings.ToLower(entry.PoolId)] = entry.Stake
	}
	for _, entry := range b.StakeDistribution {
		if entry == nil {
			return false
		}
		amount, found := amounts[strings.ToLower(entry.PoolId)]
		if !found || amount != entry.Stake {
			return false
		}
	}
	return true
}
