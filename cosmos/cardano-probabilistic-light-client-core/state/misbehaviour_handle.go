package state

import (
	storetypes "cosmossdk.io/store/types"
)

func (cs ClientState) CheckForMisbehaviour(ctx Context, cdc StateCodec, clientStore storetypes.KVStore, msg any) bool {
	if cs.Validate() != nil {
		return false
	}
	switch evidence := msg.(type) {
	case *Misbehaviour:
		conflict, err := cs.verifiedReceiptConflict(ctx, clientStore, evidence)
		return err == nil && conflict
	case *MithrilStakeCertificates:
		return cs.mithrilStakeConflict(ctx, clientStore, evidence)
	}
	return false
}

func (cs *ClientState) verifyMisbehaviour(ctx Context, clientStore storetypes.KVStore, cdc StateCodec, evidence *Misbehaviour) error {
	conflict, err := cs.verifiedReceiptConflict(ctx, clientStore, evidence)
	if err != nil {
		return err
	}
	if !conflict {
		return ErrIBCInvalidMisbehaviour
	}
	return nil
}
