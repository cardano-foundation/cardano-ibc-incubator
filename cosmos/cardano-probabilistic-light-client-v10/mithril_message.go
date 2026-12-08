package probabilistic

import (
	"reflect"
	"sync"

	storetypes "cosmossdk.io/store/types"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	state "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
)

// MithrilStakeCertificates retains the existing protobuf wire fields. The
// protobuf typedecl option lets this message carry execution-local metadata.
type MithrilStakeCertificates struct {
	Certificates []string `protobuf:"bytes,1,rep,name=certificates,proto3" json:"certificates,omitempty"`
	// XXX_ fields are excluded by gogoproto reflection, as well as its generated
	// marshalers. JSON excludes this field too. Reset clears it.
	XXX_mithrilVerification mithrilMessageVerification `json:"-"`
}

type mithrilExecution struct {
	gas   interface{ ConsumeGas(storetypes.Gas, string) }
	store storetypes.KVStore
	mode  sdk.ExecMode
}
type mithrilMessageVerification struct {
	mu    sync.Mutex
	scope mithrilExecution
	cache *mithril.VerificationCache
}

// The gas meter identifies the host execution and the module store identifies
// its rollback branch. A new transaction, simulation, CheckTx or ReCheckTx
// cannot inherit a previous execution's verification. Input/anchor mutations
// are separately checked by the shared core cache.
func coreMessageContext(ctx sdk.Context, message exported.ClientMessage) state.Context {
	result := coreContext(ctx)
	msg, ok := message.(*MithrilStakeCertificates)
	if !ok {
		return result
	}
	gas, store := ctx.GasMeter(), ctx.MultiStore().GetKVStore(SharedStoreKey)
	if gas == nil || store == nil || !reflect.TypeOf(gas).Comparable() || !reflect.TypeOf(store).Comparable() {
		return result
	}
	memo := &msg.XXX_mithrilVerification
	memo.mu.Lock()
	defer memo.mu.Unlock()
	scope := mithrilExecution{gas: gas, store: store, mode: ctx.ExecMode()}
	if memo.cache == nil || memo.scope != scope {
		memo.scope, memo.cache = scope, mithril.NewVerificationCache(result.MithrilGasConsumer())
	}
	result.MithrilVerification = memo.cache
	return result
}

// Drop references to the execution store once the keeper consumes the result.
func releaseMithrilVerification(message exported.ClientMessage, cache *mithril.VerificationCache) {
	msg, ok := message.(*MithrilStakeCertificates)
	if !ok || cache == nil {
		return
	}
	memo := &msg.XXX_mithrilVerification
	memo.mu.Lock()
	defer memo.mu.Unlock()
	if memo.cache == cache {
		memo.cache = nil
		memo.scope = mithrilExecution{}
	}
}
