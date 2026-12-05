package probabilistic

import (
	"encoding/json"
	"testing"

	"cosmossdk.io/log"
	store "cosmossdk.io/store"
	"cosmossdk.io/store/metrics"
	storetypes "cosmossdk.io/store/types"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	dbm "github.com/cosmos/cosmos-db"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/gogoproto/proto"
	"github.com/stretchr/testify/require"
)

func mithrilMessageContext(t *testing.T) sdk.Context {
	ms := store.NewCommitMultiStore(dbm.NewMemDB(), log.NewNopLogger(), metrics.NewNoOpMetrics())
	ms.MountStoreWithDB(SharedStoreKey, storetypes.StoreTypeIAVL, nil)
	require.NoError(t, ms.LoadLatestVersion())
	return sdk.NewContext(ms, cmtproto.Header{ChainID: "meter-1", Height: 1}, false, log.NewNopLogger()).WithGasMeter(storetypes.NewGasMeter(36_000_000))
}
func TestMithrilMemoCannotCrossExecutionOrRollbackBranches(t *testing.T) {
	ctx := mithrilMessageContext(t)
	msg := &MithrilStakeCertificates{Certificates: []string{"{}"}}
	first := coreMessageContext(ctx, msg).MithrilVerification
	require.NotNil(t, first)
	require.Same(t, first, coreMessageContext(ctx, msg).MithrilVerification)
	branch, _ := ctx.CacheContext()
	branched := coreMessageContext(branch, msg).MithrilVerification
	require.NotNil(t, branched)
	require.NotSame(t, first, branched)
	require.Same(t, branched, coreMessageContext(branch, msg).MithrilVerification)
	releaseMithrilVerification(msg, first)
	require.Same(t, branched, coreMessageContext(branch, msg).MithrilVerification)
	releaseMithrilVerification(msg, branched)
	require.Nil(t, msg.XXX_mithrilVerification.cache)
	fresh := ctx.WithGasMeter(storetypes.NewGasMeter(36_000_000))
	require.NotSame(t, first, coreMessageContext(fresh, msg).MithrilVerification)
	previous := coreMessageContext(ctx, msg).MithrilVerification
	for _, mode := range []sdk.ExecMode{sdk.ExecModeCheck, sdk.ExecModeReCheck, sdk.ExecModeSimulate, sdk.ExecModeFinalize} {
		next := coreMessageContext(ctx.WithExecMode(mode), msg).MithrilVerification
		if mode != ctx.ExecMode() {
			require.NotSame(t, previous, next)
		}
		previous = next
	}
}
func TestMithrilMemoIsAbsentFromEveryWireEncoding(t *testing.T) {
	msg := &MithrilStakeCertificates{Certificates: []string{"{}"}}
	before, err := proto.Marshal(msg)
	require.NoError(t, err)
	expected := []byte{0x0a, 0x02, '{', '}'}
	require.Equal(t, expected, before)
	coreMessageContext(mithrilMessageContext(t), msg)
	after, err := proto.Marshal(msg)
	require.NoError(t, err)
	require.Equal(t, before, after)
	deterministic, err := msg.XXX_Marshal(nil, true)
	require.NoError(t, err)
	require.Equal(t, before, deterministic)
	text, err := json.Marshal(msg)
	require.NoError(t, err)
	require.JSONEq(t, `{"certificates":["{}"]}`, string(text))
	decoded := new(MithrilStakeCertificates)
	require.NoError(t, proto.Unmarshal(after, decoded))
	require.Nil(t, decoded.XXX_mithrilVerification.cache)
	clone := proto.Clone(msg).(*MithrilStakeCertificates)
	require.Nil(t, clone.XXX_mithrilVerification.cache)
	require.Equal(t, msg.Certificates, clone.Certificates)
	require.NotContains(t, msg.String(), "Verification")
	msg.Reset()
	require.Nil(t, msg.XXX_mithrilVerification.cache)
}
