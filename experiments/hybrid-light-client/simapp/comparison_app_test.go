package simapp

import (
	"math/rand"
	"testing"
	"time"

	"cosmossdk.io/log"
	store "cosmossdk.io/store/types"
	wasmvm "github.com/CosmWasm/wasmvm/v2"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	lc "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10"
	abci "github.com/cometbft/cometbft/abci/types"
	cmt "github.com/cometbft/cometbft/proto/tendermint/types"
	tm "github.com/cometbft/cometbft/types"
	db "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil/mock"
	sims "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/x/auth/ante"
	auth "github.com/cosmos/cosmos-sdk/x/auth/types"
	bank "github.com/cosmos/cosmos-sdk/x/bank/types"
	wasm "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10"
	wk "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/keeper"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	transfer "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	conn "github.com/cosmos/ibc-go/v10/modules/core/03-connection/types"
	ch "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	commitment "github.com/cosmos/ibc-go/v10/modules/core/23-commitment/types"
	ibcante "github.com/cosmos/ibc-go/v10/modules/core/ante"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
	ibcsim "github.com/cosmos/ibc-go/v10/testing/simapp"
	"github.com/stretchr/testify/require"
)

const (
	hostID   = "comparison-1"
	gasPrice = "0.025stake"
)

type host struct {
	*ibcsim.SimApp
	now     time.Time
	key     *secp256k1.PrivKey
	address sdk.AccAddress
	id      string
	route   exported.LightClientModule
}

func startHost(t *testing.T, now time.Time, key *secp256k1.PrivKey, hybrid bool) (*host, *app, sdk.Context) {
	chain := ibcsim.NewSimApp(log.NewNopLogger(), db.NewMemDB(), nil, false,
		sims.AppOptionsMap{flags.FlagHome: t.TempDir()}, baseapp.SetChainID(hostID), baseapp.SetMinGasPrices(gasPrice))
	t.Cleanup(func() { require.NoError(t, chain.Close()) })
	h := &host{SimApp: chain, key: key, address: sdk.AccAddress(key.PubKey().Address()), now: now}
	// The ibc-go test app skips fee deduction. Use SDK authentication and
	// bank fees, retaining IBC's redundant relay checks during admission.
	handler, err := ante.NewAnteHandler(ante.HandlerOptions{
		AccountKeeper: chain.AccountKeeper, BankKeeper: chain.BankKeeper,
		SignModeHandler: chain.TxConfig().SignModeHandler(),
		SigGasConsumer:  ante.DefaultSigVerificationGasConsumer,
	})
	require.NoError(t, err)
	relay := ibcante.NewRedundantRelayDecorator(chain.IBCKeeper)
	chain.SetAnteHandler(func(ctx sdk.Context, tx sdk.Tx, sim bool) (sdk.Context, error) {
		ctx, err := handler(ctx, tx, sim)
		if err != nil {
			return ctx, err
		}
		return relay.AnteHandle(ctx, tx, sim, func(ctx sdk.Context, _ sdk.Tx, _ bool) (sdk.Context, error) { return ctx, nil })
	})
	clients := chain.IBCKeeper.ClientKeeper
	var w *app
	kind := lc.ModuleName
	if hybrid {
		kind = wt.Wasm
		wt.RegisterInterfaces(chain.InterfaceRegistry())
		k := store.NewKVStoreKey(wt.StoreKey)
		chain.MountKVStores(map[string]*store.KVStoreKey{wt.StoreKey: k})
		vm, err := wasmvm.NewVM(t.TempDir(), []string{"iterator"}, wt.ContractMemoryLimit, false, wt.MemoryCacheSize)
		require.NoError(t, err)
		t.Cleanup(vm.Cleanup)
		w = &app{clients: clients, authority: h.address.String()}
		w.keeper = wk.NewKeeperWithVM(chain.AppCodec(), runtime.NewKVStoreService(k), clients, w.authority, vm,
			chain.GRPCQueryRouter(), wk.WithQueryPlugins(&wk.QueryPlugins{Custom: w.query}))
		wt.RegisterMsgServer(chain.MsgServiceRouter(), w.keeper)
		w.module = wasm.NewLightClientModule(w.keeper, clients.GetStoreProvider())
		h.route = &w.module
	} else {
		lc.RegisterInterfaces(chain.InterfaceRegistry())
		chain.MountKVStores(map[string]*store.KVStoreKey{lc.ModuleName: lc.SharedStoreKey})
		native := lc.NewLightClientModule(chain.AppCodec(), clients.GetStoreProvider())
		h.route = &native
	}
	clients.AddRoute(kind, h.route)
	require.NoError(t, chain.LoadLatestVersion())
	pub, err := mock.NewPV().GetPubKey()
	require.NoError(t, err)
	validators := tm.NewValidatorSet([]*tm.Validator{tm.NewValidator(pub, 1)})
	account := auth.NewBaseAccount(h.address, key.PubKey(), 0, 0)
	balance := bank.Balance{Address: h.address.String(), Coins: sdk.NewCoins(sdk.NewInt64Coin(sdk.DefaultBondDenom, 100000000000000))}
	genesis, err := sims.GenesisStateWithValSet(chain.AppCodec(), chain.DefaultGenesis(), validators, []auth.GenesisAccount{account}, balance)
	require.NoError(t, err)
	_, err = chain.InitChain(&abci.RequestInitChain{Time: h.now, ChainId: hostID,
		ConsensusParams: sims.DefaultConsensusParams, AppStateBytes: encode(t, genesis)})
	require.NoError(t, err)
	ctx := chain.NewContextLegacy(false, cmt.Header{ChainID: hostID, Height: 1, Time: h.now})
	clients.SetParams(ctx, ct.Params{AllowedClients: []string{kind}})
	return h, w, ctx
}

func newHost(t *testing.T, f *comparison, key *secp256k1.PrivKey, hybrid bool) *host {
	h, w, ctx := startHost(t, f.hostTime, key, hybrid)
	chain := h.SimApp
	clients := chain.IBCKeeper.ClientKeeper
	if hybrid {
		w.ctx = ctx
		h.id = w.create(t, w.store(t, "v2"), 100, f.initial, f.consensus.IbcStateRoot)
	} else {
		h.id = clients.GenerateClientIdentifier(ctx, lc.ModuleName)
		private := clients.GetStoreProvider().ClientStore(ctx, h.id)
		_, _, err := lc.InitializeFromTrustedCheckpoint(ctx, chain.AppCodec(), private, f.client, f.consensus, []byte(f.bootstrapCert))
		require.NoError(t, err)
	}
	require.Equal(t, exported.Active, h.route.Status(ctx, h.id))
	if f.vector != nil {
		h.finalize(t)
		return h
	}
	// Start with a working unordered transfer channel. Send one funded packet
	// that will time out before the first new Cardano checkpoint.
	h.openTransfer(ctx, "connection-0", "channel-0")
	channels := chain.IBCKeeper.ChannelKeeper
	outgoing := transfer.NewMsgTransfer("transfer", "channel-0", sdk.NewInt64Coin(sdk.DefaultBondDenom, 100),
		h.address.String(), "cardano-recipient", ct.ZeroHeight(), f.timeout.TimeoutTimestamp, "")
	_, err := chain.TransferKeeper.Transfer(ctx, outgoing)
	require.NoError(t, err)
	require.Equal(t, ch.CommitPacket(f.timeout), channels.GetPacketCommitment(ctx, "transfer", "channel-0", 1))
	h.finalize(t)
	return h
}

func (h *host) openTransfer(ctx sdk.Context, connectionID, channelID string) {
	counterparty := conn.NewCounterparty("07-tendermint-0", "connection-0", commitment.NewMerklePrefix([]byte("ibc")))
	connection := conn.NewConnectionEnd(conn.OPEN, h.id, counterparty, conn.GetCompatibleVersions(), 0)
	h.IBCKeeper.ConnectionKeeper.SetConnection(ctx, connectionID, connection)
	channels := h.IBCKeeper.ChannelKeeper
	channel := ch.NewChannel(ch.OPEN, ch.UNORDERED, ch.NewCounterparty("transfer", "channel-0"), []string{connectionID}, transfer.V1)
	channels.SetChannel(ctx, "transfer", channelID, channel)
	channels.SetNextSequenceSend(ctx, "transfer", channelID, 1)
}

func (h *host) context() sdk.Context {
	return h.NewUncachedContext(false, cmt.Header{ChainID: hostID, Height: h.LastBlockHeight(), Time: h.now})
}

func (h *host) finalize(t *testing.T, txs ...[]byte) (*abci.ResponseFinalizeBlock, time.Duration) {
	t.Helper()
	h.now = h.now.Add(time.Second)
	req := &abci.RequestFinalizeBlock{Time: h.now, Height: h.LastBlockHeight() + 1, Txs: txs}
	start := time.Now()
	response, err := h.FinalizeBlock(req)
	elapsed := time.Since(start)
	require.NoError(t, err)
	_, err = h.Commit()
	require.NoError(t, err)
	return response, elapsed
}

type cost struct {
	Transactions int
	Bytes        int
	Gas          uint64
	Fee          int64
	FinalizeUS   int64
	MaxTxGas     uint64
	MaxGasWanted uint64
	ProofUS      int64
	CheckUS      int64
}

func (h *host) balance() int64 {
	return h.BankKeeper.GetBalance(h.context(), h.address, sdk.DefaultBondDenom).Amount.Int64()
}

func (h *host) send(t *testing.T, total *cost, msgs ...sdk.Msg) {
	t.Helper()
	h.sendWithDelta(t, total, 0, msgs...)
}

func (h *host) sendWithDelta(t *testing.T, total *cost, delta int64, msgs ...sdk.Msg) {
	t.Helper()
	acc := h.AccountKeeper.GetAccount(h.context(), h.address)
	sign := func(limit uint64) ([]byte, int64) {
		// Round the fee up to the nearest whole unit at 0.025 stake/gas.
		fee := int64((limit + 39) / 40)
		tx, err := sims.GenSignedMockTx(rand.New(rand.NewSource(1)), h.TxConfig(), msgs,
			sdk.NewCoins(sdk.NewInt64Coin(sdk.DefaultBondDenom, fee)), limit, hostID,
			[]uint64{acc.GetAccountNumber()}, []uint64{acc.GetSequence()}, h.key)
		require.NoError(t, err)
		raw, err := h.TxConfig().TxEncoder()(tx)
		require.NoError(t, err)
		return raw, fee
	}
	raw, _ := sign(state.MaxOperationGas)
	estimate, _, err := h.Simulate(raw)
	require.NoError(t, err, "simulation at %d", h.LastBlockHeight())
	// Both relayers request a 20% margin over simulation.
	limit := (estimate.GasUsed*6 + 4) / 5
	require.LessOrEqual(t, limit, state.MaxOperationGas)
	raw, fee := sign(limit)
	require.LessOrEqual(t, len(raw), state.MaxOperationSignedBytes)
	before := h.balance()
	start := time.Now()
	admission, err := h.CheckTx(&abci.RequestCheckTx{Tx: raw})
	total.CheckUS += time.Since(start).Microseconds()
	require.NoError(t, err)
	require.Zero(t, admission.Code, "%s", admission.Log)
	result, elapsed := h.finalize(t, raw)
	require.Len(t, result.TxResults, 1)
	r := result.TxResults[0]
	require.Zero(t, r.Code, "%s", r.Log)
	require.Equal(t, int64(limit), admission.GasWanted)
	require.Equal(t, int64(limit), r.GasWanted)
	total.MaxGasWanted = max(total.MaxGasWanted, limit)
	total.MaxTxGas = max(total.MaxTxGas, uint64(r.GasUsed))
	require.Equal(t, before-fee+delta, h.balance())
	total.Transactions++
	total.Bytes += len(raw)
	total.Gas += uint64(r.GasUsed)
	total.Fee += fee
	total.FinalizeUS += elapsed.Microseconds()
}
