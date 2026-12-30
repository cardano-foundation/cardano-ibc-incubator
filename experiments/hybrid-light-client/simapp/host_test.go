package simapp

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"

	"cosmossdk.io/store/types"
	wasmvm "github.com/CosmWasm/wasmvm/v2"
	"github.com/cardano-foundation/cardano-ibc-incubator/experiments/hybrid-light-client/simapp/wasmhost"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wasm "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10"
	wk "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/keeper"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	ck "github.com/cosmos/ibc-go/v10/modules/core/02-client/keeper"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/stretchr/testify/require"
)

type app struct {
	ctx       sdk.Context
	clients   *ck.Keeper
	keeper    wk.Keeper
	module    wasm.LightClientModule
	authority string
	stats     counters
}

func newApp(t *testing.T) *app {
	t.Helper()
	keys := types.NewKVStoreKeys("ibc", wt.StoreKey)
	ctx := testutil.DefaultContextWithKeys(keys, nil, nil).WithBlockHeight(10).WithChainID("probe-1").WithBlockTime(time.Unix(1800000000, 0).UTC())
	registry := codectypes.NewInterfaceRegistry()
	ct.RegisterInterfaces(registry)
	wt.RegisterInterfaces(registry)
	cdc := codec.NewProtoCodec(registry)
	clients := ck.NewKeeper(cdc, runtime.NewKVStoreService(keys["ibc"]), nil, nil)
	clients.SetParams(ctx, ct.Params{AllowedClients: []string{wt.Wasm}})
	clients.SetNextClientSequence(ctx, 0)
	vm, err := wasmvm.NewVM(t.TempDir(), []string{"iterator"}, wt.ContractMemoryLimit, false, wt.MemoryCacheSize)
	require.NoError(t, err)
	t.Cleanup(vm.Cleanup)
	a := &app{ctx: ctx, clients: clients, authority: sdk.AccAddress(bytes.Repeat([]byte{1}, 20)).String()}
	a.keeper = wk.NewKeeperWithVM(cdc, runtime.NewKVStoreService(keys[wt.StoreKey]), clients, a.authority, vm,
		baseapp.NewGRPCQueryRouter(), wk.WithQueryPlugins(&wk.QueryPlugins{Custom: a.query}))
	a.module = wasm.NewLightClientModule(a.keeper, clients.GetStoreProvider())
	clients.AddRoute(wt.Wasm, &a.module)
	return a
}

// Test-only instrumentation. Never used to decide query results or charges.
type counters struct {
	Queries    int
	QueryBytes int
	QueryGas   uint64
}

func (a *app) query(ctx sdk.Context, raw json.RawMessage) ([]byte, error) {
	a.stats.Queries++
	a.stats.QueryBytes += len(raw)
	defer func() { a.stats.QueryGas += ctx.GasMeter().GasConsumed() }()
	return wasmhost.Query(ctx, raw)
}
