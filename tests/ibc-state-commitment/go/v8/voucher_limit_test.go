package probabilistic

import (
	"testing"

	sdkmath "cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	transfertypes "github.com/cosmos/ibc-go/v8/modules/apps/transfer/types"
	"github.com/stretchr/testify/require"
)

func TestVoucherLimitAcknowledgementRefundsOnce(t *testing.T) {
	h := newUpgradeHarness(t)
	amount, ok := sdkmath.NewIntFromString("100000000000000000000")
	require.True(t, ok)
	coin := sdk.NewCoin("inj", amount)
	funds := sdk.NewCoins(coin)
	require.NoError(t, h.app.BankKeeper.MintCoins(h.ctx, minttypes.ModuleName, funds))
	require.NoError(t, h.app.BankKeeper.SendCoinsFromModuleToAccount(h.ctx, minttypes.ModuleName, h.user, funds))

	escrow := transfertypes.GetEscrowAddress(upgradePort, upgradeLocalChannel)
	balance := func(who sdk.AccAddress) sdkmath.Int {
		return h.app.BankKeeper.GetBalance(h.ctx, who, coin.Denom).Amount
	}
	packet, err := h.sendLocally(coin)
	require.NoError(t, err)
	require.True(t, balance(h.user).IsZero())
	require.Equal(t, amount, balance(escrow))

	// Use the exact bytes committed by the Cardano receive validator.
	ack := []byte(`{"error":"Cardano voucher mint limit exceeded"}`)
	h.recvOnCardano(packet, ack)
	commit := h.commit(h.ctx.BlockTime(), upgradeRoutes[0].client)
	require.Error(t, h.ackLocally(commit, packet, successAck))
	require.Equal(t, amount, balance(escrow))
	require.NoError(t, h.ackLocally(commit, packet, ack))
	require.True(t, balance(escrow).IsZero())
	require.Equal(t, amount, balance(h.user))

	// ibc-go treats a duplicate relay as a no-op.
	require.NoError(t, h.ackLocally(commit, packet, ack))
	require.Equal(t, amount, balance(h.user))
}
