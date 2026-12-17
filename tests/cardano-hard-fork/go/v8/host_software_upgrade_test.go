package probabilistic

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"cosmossdk.io/core/header"
	storetypes "cosmossdk.io/store/types"
	upgradetypes "cosmossdk.io/x/upgrade/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	"github.com/cosmos/cosmos-sdk/x/gov"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	transfertypes "github.com/cosmos/ibc-go/v8/modules/apps/transfer/types"
	clienttypes "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	channeltypes "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	host "github.com/cosmos/ibc-go/v8/modules/core/24-host"
	"github.com/cosmos/ibc-go/v8/modules/core/exported"
	"github.com/stretchr/testify/require"
)

// The ordinary channel harness uses a fixed timeout in 2090. Here the packet
// needs to expire while governance upgrades the host.
func (h *upgradeHarness) sendLocallyUntil(coin sdk.Coin, timeout uint64) (channeltypes.Packet, error) {
	msg := transfertypes.NewMsgTransfer(upgradePort, upgradeLocalChannel, coin, h.user.String(), "addr_test_cardano_receiver", clienttypes.ZeroHeight(), timeout, "")
	response, err := h.app.TransferKeeper.Transfer(h.ctx, msg)
	if err != nil {
		return channeltypes.Packet{}, err
	}
	denom := coin.Denom
	if strings.HasPrefix(denom, "ibc/") {
		trace, err := h.app.TransferKeeper.DenomPathFromHash(h.ctx, denom)
		require.NoError(h.t, err)
		denom = trace
	}
	data := transfertypes.NewFungibleTokenPacketData(denom, coin.Amount.String(), h.user.String(), "addr_test_cardano_receiver", "").GetBytes()
	return channeltypes.NewPacket(data, response.Sequence, upgradePort, upgradeLocalChannel, upgradePort, upgradeCardanoChannel, clienttypes.ZeroHeight(), timeout), nil
}

// Exercise the SDK vote and upgrade handler on a populated app. As in the
// Injective rehearsal, this compatible plan has no store migrations.
func (h *upgradeHarness) applyHostUpgrade(activate func()) {
	t := h.t
	t.Helper()
	nextBlock := func() {
		h.advance(time.Second)
		h.ctx = h.ctx.WithHeaderInfo(header.Info{Height: h.ctx.BlockHeight(), Time: h.ctx.BlockTime(), ChainID: h.ctx.ChainID()})
	}
	nextBlock()
	k := &h.app.GovKeeper
	params, err := k.Params.Get(h.ctx)
	require.NoError(t, err)
	period := time.Second
	params.VotingPeriod = &period
	params.MinDeposit = sdk.NewCoins(sdk.NewInt64Coin(sdk.DefaultBondDenom, 1))
	require.NoError(t, k.Params.Set(h.ctx, params))
	plan := upgradetypes.Plan{Name: "cardano-rehearsal-upgrade", Height: h.ctx.BlockHeight() + 3}
	msg := &upgradetypes.MsgSoftwareUpgrade{Authority: h.user.String(), Plan: plan}
	_, err = k.SubmitProposal(h.ctx, []sdk.Msg{msg}, "", "Invalid authority", "Attempt to schedule a plan.", h.user, false)
	require.ErrorIs(t, err, govtypes.ErrInvalidSigner)
	msg.Authority = k.GetGovernanceAccount(h.ctx).GetAddress().String()
	proposal, err := k.SubmitProposal(h.ctx, []sdk.Msg{msg}, "", "Upgrade Cardano verifier", "Preserve the existing Cardano client and transfer channel.", h.user, false)
	require.NoError(t, err)
	voting, err := k.AddDeposit(h.ctx, proposal.Id, h.user, params.MinDeposit)
	require.NoError(t, err)
	require.True(t, voting)
	delegations, err := h.app.StakingKeeper.GetAllDelegations(h.ctx)
	require.NoError(t, err)
	require.Len(t, delegations, 1)
	voter, err := sdk.AccAddressFromBech32(delegations[0].DelegatorAddress)
	require.NoError(t, err)
	require.NoError(t, k.AddVote(h.ctx, proposal.Id, voter, govv1.NewNonSplitVoteOption(govv1.OptionYes), ""))
	nextBlock()
	require.NoError(t, gov.EndBlocker(h.ctx, k))
	passed, err := k.Proposals.Get(h.ctx, proposal.Id)
	require.NoError(t, err)
	require.Equal(t, govv1.StatusPassed, passed.Status, passed.FailedReason)
	scheduled, err := h.app.UpgradeKeeper.GetUpgradePlan(h.ctx)
	require.NoError(t, err)
	require.Equal(t, plan, scheduled)
	nextBlock()
	_, err = h.app.PreBlocker(h.ctx, nil)
	require.NoError(t, err)
	nextBlock()
	_, err = h.app.PreBlocker(h.ctx, nil)
	require.ErrorContains(t, err, `UPGRADE "`+plan.Name+`" NEEDED`)
	calls := 0
	h.app.UpgradeKeeper.SetUpgradeHandler(plan.Name, func(_ context.Context, p upgradetypes.Plan, versions module.VersionMap) (module.VersionMap, error) {
		require.Equal(t, plan, p)
		if activate != nil {
			activate()
		}
		calls++
		return versions, nil
	})
	_, err = h.app.PreBlocker(h.ctx, nil)
	require.NoError(t, err)
	nextBlock()
	_, err = h.app.PreBlocker(h.ctx, nil)
	require.NoError(t, err)
	require.Equal(t, 1, calls)
	height, err := h.app.UpgradeKeeper.GetDoneHeight(h.ctx, plan.Name)
	require.NoError(t, err)
	require.Equal(t, plan.Height, height)
}

// There are no IBC transactions or schema migrations during the handover.
// Include the client's private snapshots and delay metadata as well as the
// public commitments. A client with the right ID alone cannot resume proofs.
func (h *upgradeHarness) hostStores() map[string]map[string]string {
	h.t.Helper()
	result := make(map[string]map[string]string)
	for _, key := range []storetypes.StoreKey{h.app.GetKey(exported.StoreKey), h.app.GetKey(transfertypes.StoreKey), SharedStoreKey} {
		values := make(map[string]string)
		it := h.ctx.KVStore(key).Iterator(nil, nil)
		for ; it.Valid(); it.Next() {
			values[string(it.Key())] = string(it.Value())
		}
		require.NoError(h.t, it.Close())
		require.NotEmpty(h.t, values, key.Name())
		result[key.Name()] = values
	}
	return result
}

// The Cardano checkpoints are fixtures. Governance, proof verification,
// packet delivery, the bank and transfer accounting run in ibc-go's SimApp.
func TestHostSoftwareUpgradeInFlight(t *testing.T) {
	h := newUpgradeHarness(t)
	client := upgradeRoutes[0].client
	voucher := transfertypes.ParseDenomTrace(upgradePort + "/" + upgradeLocalChannel + "/lovelace").IBCDenom()
	escrow := transfertypes.GetEscrowAddress(upgradePort, upgradeLocalChannel)
	checkBalances := func(userStake, locked, vouchers int64) {
		t.Helper()
		bank := h.app.BankKeeper
		require.Equal(t, userStake, bank.GetBalance(h.ctx, h.user, sdk.DefaultBondDenom).Amount.Int64())
		require.Equal(t, locked, bank.GetBalance(h.ctx, escrow, sdk.DefaultBondDenom).Amount.Int64())
		require.Equal(t, locked, h.app.TransferKeeper.GetTotalEscrowForDenom(h.ctx, sdk.DefaultBondDenom).Amount.Int64())
		require.Equal(t, vouchers, bank.GetBalance(h.ctx, h.user, voucher).Amount.Int64())
		require.Equal(t, vouchers, bank.GetSupply(h.ctx, voucher).Amount.Int64())
	}

	// One receive completed before the upgrade. The second is still in flight.
	received := cardanoPacket(1, "lovelace", "100", h.user.String())
	pending := cardanoPacket(2, "lovelace", "50", h.user.String())
	h.sendFromCardano(received)
	h.sendFromCardano(pending)
	first := h.commit(h.ctx.BlockTime(), client)
	require.NoError(t, h.recvLocally(first, received))
	checkBalances(10000, 0, 100)

	deadline := uint64(h.ctx.BlockTime().Add(3 * time.Second).UnixNano())
	success, err := h.sendLocallyUntil(sdk.NewInt64Coin(sdk.DefaultBondDenom, 1000), deadline)
	require.NoError(t, err)
	rejected, err := h.sendLocally(sdk.NewInt64Coin(sdk.DefaultBondDenom, 700))
	require.NoError(t, err)
	native, err := h.sendLocallyUntil(sdk.NewInt64Coin(sdk.DefaultBondDenom, 300), deadline)
	require.NoError(t, err)
	burned, err := h.sendLocallyUntil(sdk.NewInt64Coin(voucher, 40), deadline)
	require.NoError(t, err)
	failure := channeltypes.NewErrorAcknowledgement(errors.New("transfer rejected")).Acknowledgement()
	h.recvOnCardano(success, successAck)
	h.recvOnCardano(rejected, failure)
	for _, p := range []channeltypes.Packet{success, rejected} {
		h.lane[host.PacketReceiptPath(p.DestinationPort, p.DestinationChannel, p.Sequence)] = []byte{0x40}
	}
	before := h.commit(h.ctx.BlockTime(), client)
	checkBalances(8000, 2000, 60)
	stores := h.hostStores()
	h.applyHostUpgrade(nil)
	require.Equal(t, stores, h.hostStores())
	checkBalances(8000, 2000, 60)

	// A previously processed receive stays a no-op. The undelivered packet
	// and both acknowledgements still verify against pre-upgrade roots.
	receive := func(p channeltypes.Packet, expected channeltypes.ResponseResultType) {
		t.Helper()
		proof := first.laneProof(t, host.PacketCommitmentPath(p.SourcePort, p.SourceChannel, p.Sequence))
		res, err := h.app.IBCKeeper.RecvPacket(h.ctx, channeltypes.NewMsgRecvPacket(p, proof, first.height, h.relayer))
		require.NoError(t, err)
		require.Equal(t, expected, res.Result)
	}
	receive(received, channeltypes.NOOP)
	receive(pending, channeltypes.SUCCESS)
	receive(pending, channeltypes.NOOP)
	checkBalances(8000, 2000, 110)
	acknowledge := func(p channeltypes.Packet, ack []byte) {
		t.Helper()
		proof := before.laneProof(t, host.PacketAcknowledgementPath(p.DestinationPort, p.DestinationChannel, p.Sequence))
		for _, expected := range []channeltypes.ResponseResultType{channeltypes.SUCCESS, channeltypes.NOOP} {
			res, err := h.app.IBCKeeper.Acknowledgement(h.ctx, channeltypes.NewMsgAcknowledgement(p, ack, proof, before.height, h.relayer))
			require.NoError(t, err)
			require.Equal(t, expected, res.Result)
		}
	}
	// A real success proof cannot be turned into a refund after the upgrade.
	require.Error(t, h.ackLocally(before, success, failure))
	checkBalances(8000, 2000, 110)
	acknowledge(success, successAck)
	checkBalances(8000, 2000, 110)
	acknowledge(rejected, failure)
	checkBalances(8700, 1300, 110)

	// Local time has passed the deadline. Only a sufficiently recent
	// counterparty proof of non-receipt can refund either kind of asset.
	timeout := func(c cardanoCommit, p channeltypes.Packet) (*channeltypes.MsgTimeoutResponse, error) {
		proof, _ := acceptanceProof(t, c.lane, host.PacketReceiptPath(p.DestinationPort, p.DestinationChannel, p.Sequence))
		return h.app.IBCKeeper.Timeout(h.ctx, channeltypes.NewMsgTimeout(p, 1, proof, c.height, h.relayer))
	}
	_, err = timeout(before, native)
	require.ErrorContains(t, err, "packet timeout not reached")
	checkBalances(8700, 1300, 110)
	after := h.commit(h.ctx.BlockTime(), client)
	// A relayer cannot obtain a refund for the acknowledged send.
	duplicate, err := timeout(after, success)
	require.NoError(t, err)
	require.Equal(t, channeltypes.NOOP, duplicate.Result)
	checkBalances(8700, 1300, 110)
	for _, p := range []channeltypes.Packet{native, burned} {
		for _, expected := range []channeltypes.ResponseResultType{channeltypes.SUCCESS, channeltypes.NOOP} {
			res, err := timeout(after, p)
			require.NoError(t, err)
			require.Equal(t, expected, res.Result)
		}
	}
	checkBalances(9000, 1000, 150)
	for _, p := range []channeltypes.Packet{success, rejected, native, burned} {
		require.Empty(t, h.app.IBCKeeper.ChannelKeeper.GetPacketCommitment(h.ctx, p.SourcePort, p.SourceChannel, p.Sequence))
	}
	following, err := h.sendLocally(sdk.NewInt64Coin(sdk.DefaultBondDenom, 1))
	require.NoError(t, err)
	require.Equal(t, burned.Sequence+1, following.Sequence)
	checkBalances(8999, 1001, 150)
}
