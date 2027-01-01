package app

import (
	"fmt"
	"time"

	"cosmossdk.io/store/rootmulti"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wasmkeeper "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/keeper"
)

// The pinned SDK starts CheckTx and simulation with an empty header until
// the next commit. Read the timestamp once from the version we loaded.
type admissionHeader struct {
	height int64
	time   time.Time
}

func (h *admissionHeader) load(app *InjectiveApp) error {
	// Code is outside the SDK's KV stores. Without this extension a new
	// node restores the client records but cannot run their contract.
	if manager := app.SnapshotManager(); manager != nil {
		if err := manager.RegisterExtensions(wasmkeeper.NewWasmSnapshotter(app.CommitMultiStore(), &app.IBCWasmKeeper)); err != nil {
			return err
		}
	}
	h.height = app.LastBlockHeight()
	if h.height == 0 {
		return nil
	}
	if err := wasmkeeper.InitializePinnedCodes(app.NewContext(true)); err != nil {
		return err
	}
	if store, ok := app.CommitMultiStore().(*rootmulti.Store); ok {
		info, err := store.GetCommitInfo(h.height)
		if err == nil && info.Version == h.height {
			h.time = info.Timestamp
		}
	}
	// A restored snapshot may lack commit metadata. Keep the node able to
	// process blocks even when local admission has to wait for a header.
	return nil
}

func (h *admissionHeader) wrap(next sdk.AnteHandler) sdk.AnteHandler {
	return func(ctx sdk.Context, tx sdk.Tx, simulate bool) (sdk.Context, error) {
		if (ctx.IsCheckTx() || simulate) && ctx.BlockHeight() == 0 && ctx.BlockTime().IsZero() && h.height > 0 {
			if h.time.IsZero() {
				return ctx, fmt.Errorf("missing timestamp for committed height %d", h.height)
			}
			info := ctx.HeaderInfo()
			info.Height, info.Time = h.height, h.time
			ctx = ctx.WithBlockHeight(h.height).WithBlockTime(h.time).WithHeaderInfo(info)
		}
		return next(ctx, tx, simulate)
	}
}
