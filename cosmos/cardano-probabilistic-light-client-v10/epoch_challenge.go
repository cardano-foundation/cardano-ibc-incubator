package probabilistic

import (
	storetypes "cosmossdk.io/store/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

func (cs ClientState) epochChallenge(epoch uint64) *EpochContextChallenge {
	for _, challenge := range cs.EpochContextChallenges {
		if challenge != nil && challenge.Epoch == epoch {
			return challenge
		}
	}
	return nil
}
func (cs ClientState) verifyEpochUsable(ctx sdk.Context, private storetypes.KVStore, epoch uint64) error {
	return adapterError(toCoreClientState(&cs).VerifyEpochUsable(coreContext(ctx), private, epoch))
}
