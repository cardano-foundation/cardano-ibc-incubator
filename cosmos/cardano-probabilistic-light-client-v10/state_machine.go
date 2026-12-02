package probabilistic

import (
	errorsmod "cosmossdk.io/errors"
	storetypes "cosmossdk.io/store/types"
	state "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	clienttypes "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
)

func coreMessage(msg exported.ClientMessage) any {
	switch msg := msg.(type) {
	case *ProbabilisticHeader:
		return toCoreProbabilisticHeader(msg)
	case *Misbehaviour:
		return toCoreMisbehaviour(msg)
	case *MithrilStakeCertificates:
		return toCoreMithrilStakeCertificates(msg)
	default:
		return msg
	}
}

func (cs *ClientState) VerifyClientMessage(ctx sdk.Context, cdc codec.BinaryCodec, store storetypes.KVStore, msg exported.ClientMessage) error {
	if err := msg.ValidateBasic(); err != nil {
		return err
	}
	execution := coreMessageContext(ctx, msg)
	verified := false
	defer func() {
		if !verified {
			releaseMithrilVerification(msg, execution.MithrilVerification)
		}
	}()
	err := adapterError(toCoreClientState(cs).VerifyClientMessage(execution, coreCodec{cdc}, store, coreMessage(msg)))
	verified = err == nil
	return err
}

func (cs ClientState) CheckForMisbehaviour(ctx sdk.Context, cdc codec.BinaryCodec, store storetypes.KVStore, msg exported.ClientMessage) bool {
	return toCoreClientState(&cs).CheckForMisbehaviour(coreMessageContext(ctx, msg), coreCodec{cdc}, store, coreMessage(msg))
}

func (cs *ClientState) UpdateState(ctx sdk.Context, cdc codec.BinaryCodec, store storetypes.KVStore, msg exported.ClientMessage) []exported.Height {
	// IBC's recheck decorator omits VerifyClientMessage. The speculative
	// CheckTx cache is never authoritative. DeliverTx always verifies the
	// operation again before consuming its result in the transaction cache.
	if ctx.IsReCheckTx() && cs.StorageVersion == state.StorageVersion {
		if header, ok := msg.(*ProbabilisticHeader); ok && header.ObservationChunk != nil {
			return nil
		}
	}
	shared := toCoreClientState(cs)
	execution := coreMessageContext(ctx, msg)
	defer releaseMithrilVerification(msg, execution.MithrilVerification)
	heights := shared.UpdateState(execution, coreCodec{cdc}, store, coreMessage(msg))
	*cs = *fromCoreClientState(shared)
	return mapCoreSlice(heights, func(h state.HeightValue) exported.Height {
		return clienttypes.NewHeight(h.GetRevisionNumber(), h.GetRevisionHeight())
	})
}

func (cs ClientState) UpdateStateOnMisbehaviour(ctx sdk.Context, cdc codec.BinaryCodec, store storetypes.KVStore, msg exported.ClientMessage) {
	execution := coreMessageContext(ctx, msg)
	defer releaseMithrilVerification(msg, execution.MithrilVerification)
	toCoreClientState(&cs).UpdateStateOnMisbehaviour(execution, coreCodec{cdc}, store, coreMessage(msg))
}

func (cs ClientState) CheckSubstituteAndUpdateState(ctx sdk.Context, cdc codec.BinaryCodec, subjectStore, substituteStore storetypes.KVStore, substitute exported.ClientState) error {
	candidate, ok := substitute.(*ClientState)
	if !ok {
		return errorsmod.Wrapf(clienttypes.ErrInvalidClient, "expected type %T, got %T", &ClientState{}, substitute)
	}
	return adapterError(toCoreClientState(&cs).CheckSubstituteAndUpdateState(coreContext(ctx), coreCodec{cdc}, subjectStore, substituteStore, toCoreClientState(candidate)))
}

func IsMatchingClientState(subject, substitute ClientState) bool {
	return state.IsMatchingClientState(*toCoreClientState(&subject), *toCoreClientState(&substitute))
}
