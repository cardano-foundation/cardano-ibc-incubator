package probabilistic

import (
	"testing"
	"time"

	state "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	sdk "github.com/cosmos/cosmos-sdk/types"
	clienttypes "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	host "github.com/cosmos/ibc-go/v10/modules/core/24-host"
	tendermint "github.com/cosmos/ibc-go/v10/modules/light-clients/07-tendermint"
	"github.com/stretchr/testify/require"
)

func TestMaintenanceRejectsInvalidClientID(t *testing.T) {
	app, ctx, _ := newBoundaryTestApp(t, time.Now())
	keeper := app.IBCKeeper.ClientKeeper
	const foreignID = "07-tendermint-0"
	keeper.SetClientState(ctx, foreignID, &tendermint.ClientState{ChainId: "partner-1"})
	server := storageServer{app.AppCodec(), keeper}
	msg := &MsgContinueClient{
		Signer: sdk.AccAddress(make([]byte, 20)).String(), ClientId: foreignID, Operation: state.ObservationCleanup,
	}
	_, err := server.ContinueClient(ctx, msg)
	require.ErrorIs(t, err, clienttypes.ErrInvalidClientType)

	msg.ClientId = "malformed"
	_, err = server.ContinueClient(ctx, msg)
	require.ErrorIs(t, err, host.ErrInvalidID)
}
