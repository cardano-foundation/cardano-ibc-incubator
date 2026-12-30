package hybrid

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"testing"
	"time"

	"cosmossdk.io/log"
	sdkmath "cosmossdk.io/math"
	"cosmossdk.io/store/snapshots"
	snapshottypes "cosmossdk.io/store/snapshots/types"
	"github.com/InjectiveLabs/injective-core/injective-chain/app"
	lc "github.com/InjectiveLabs/injective-core/injective-chain/modules/cardano-probabilistic-light-client"
	abci "github.com/cometbft/cometbft/abci/types"
	cmt "github.com/cometbft/cometbft/api/cometbft/types/v1"
	tm "github.com/cometbft/cometbft/types"
	db "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	clienttx "github.com/cosmos/cosmos-sdk/client/tx"
	"github.com/cosmos/cosmos-sdk/testutil/mock"
	sims "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	signing "github.com/cosmos/cosmos-sdk/types/tx/signing"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"
	auth "github.com/cosmos/cosmos-sdk/x/auth/types"
	bank "github.com/cosmos/cosmos-sdk/x/bank/types"
	gov "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	slash "github.com/cosmos/cosmos-sdk/x/slashing/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	transfer "github.com/cosmos/ibc-go/v8/modules/apps/transfer/types"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	conn "github.com/cosmos/ibc-go/v8/modules/core/03-connection/types"
	ch "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	commitment "github.com/cosmos/ibc-go/v8/modules/core/23-commitment/types"
	path "github.com/cosmos/ibc-go/v8/modules/core/24-host"
	"github.com/cosmos/ibc-go/v8/modules/core/exported"
	"github.com/stretchr/testify/require"
)

const chain = "injective-777"

// Protobuf values are marshalled by the v10 fixture builder and decoded
// here by the partner's v8 application.
type fixture struct {
	Steps                        []step
	Traffic                      map[string][]byte
	Size                         int
	Address                      string
	Time                         time.Time
	Height, Epoch                uint64
	Client, Consensus, Initial   []byte
	Next, Stake, Cert, Root      []byte
	Proof, Absent, Recv, Timeout []byte
	Ack, AckProof, AckUpdate     []byte
	Fork, Invalid, Depth, Wide   []byte
	Full                         [][]byte
	Bootstrap, Raw               string
	Avk, Params                  string
	Expected                     []byte
	Blocks, Headers, Obs         [][]byte
}

const (
	maxGas        = 75_000_000
	blockGas      = 150_000_000
	maxBlockBytes = 4 << 20
	price         = 500_000_000
)

type host struct {
	*app.InjectiveApp
	t                   *testing.T
	f                   fixture
	id, authority, home string
	hybrid              bool
	v1, v2              []byte
	now                 time.Time
	val                 abci.Validator
}

func read(t *testing.T, name string) []byte {
	b, e := os.ReadFile(name)
	require.NoError(t, e)
	return b
}

func enc(t *testing.T, o any) []byte {
	t.Helper()
	b, err := json.Marshal(o)
	require.NoError(t, err)
	return b
}

func (h *host) context() sdk.Context {
	return h.NewUncachedContext(false, cmt.Header{Height: h.LastBlockHeight(), Time: h.now, ChainID: chain})
}

func (h *host) client() exported.ClientState {
	c, ok := h.IBCKeeper.ClientKeeper.GetClientState(h.context(), h.id)
	require.True(h.t, ok)
	return c
}

func (h *host) block(txs ...[]byte) *abci.FinalizeBlockResponse {
	height := h.LastBlockHeight() + 1
	hash := sha256.Sum256([]byte(fmt.Sprint("inj-1412-", height)))
	h.now = h.now.Add(time.Second)
	r, e := h.FinalizeBlock(&abci.FinalizeBlockRequest{
		Height: height, Time: h.now, Hash: hash[:], Txs: txs,
		DecidedLastCommit: abci.CommitInfo{Votes: []abci.VoteInfo{{Validator: h.val, BlockIdFlag: 2}}},
	})
	require.NoError(h.t, e)
	_, e = h.Commit()
	require.NoError(h.t, e)
	return r
}

func (h *host) sign(gas uint64, msgs ...sdk.Msg) []byte { return h.signAt(0, gas, msgs...) }

func (h *host) signAt(delta, gas uint64, msgs ...sdk.Msg) []byte {
	t := h.t
	account := h.AccountKeeper.GetAccount(h.context(), signer())
	seq := account.GetSequence() + delta
	b := h.TxConfig().NewTxBuilder()
	require.NoError(t, b.SetMsgs(msgs...))
	b.SetGasLimit(gas)
	b.SetFeeAmount(sdk.NewCoins(sdk.NewCoin("inj", sdkmath.NewIntFromUint64(gas).MulRaw(price))))
	const mode = signing.SignMode_SIGN_MODE_DIRECT
	sig := signing.SignatureV2{
		PubKey: key().PubKey(), Data: &signing.SingleSignatureData{SignMode: mode}, Sequence: seq,
	}
	require.NoError(t, b.SetSignatures(sig))
	data := authsigning.SignerData{
		ChainID: chain, AccountNumber: account.GetAccountNumber(), Sequence: seq, PubKey: key().PubKey(),
	}
	signed, e := clienttx.SignWithPrivKey(context.Background(), mode, data, b, key(), h.TxConfig(), seq)
	require.NoError(t, e)
	require.NoError(t, b.SetSignatures(signed))
	raw, e := h.TxConfig().TxEncoder()(b.GetTx())
	require.NoError(t, e)
	return raw
}

func (h *host) balance(denom string) sdkmath.Int {
	return h.BankKeeper.GetBalance(h.context(), signer(), denom).Amount
}

func (h *host) send(label string, msgs ...sdk.Msg) {
	h.t.Helper()
	h.submit(label, true, msgs...)
}

func (h *host) submit(label string, recheck bool, msgs ...sdk.Msg) {
	t := h.t
	t.Helper()
	pre := h.sign(maxGas, msgs...)
	info, _, e := h.Simulate(pre)
	require.NoErrorf(t, e, "%s simulation bytes=%d gas=%d", label, len(pre), info.GasUsed)
	gas := uint64(math.Ceil(float64(info.GasUsed) * 1.8))
	raw := h.sign(gas, msgs...)
	if label == "proposal" && gas > maxGas {
		fail, err := h.CheckTx(&abci.CheckTxRequest{Tx: raw, Type: abci.CHECK_TX_TYPE_CHECK})
		require.NoError(t, err)
		require.NotZero(t, fail.Code)
		require.Contains(t, fail.Log, "Too much gas wanted")
		fmt.Printf("Rejected proposal at 1.8x: %s\n", fail.Log)
		gas = uint64(math.Ceil(float64(info.GasUsed) * 1.3))
		raw = h.sign(gas, msgs...)
	}
	before := h.balance("inj")
	start := time.Now()
	check, e := h.CheckTx(&abci.CheckTxRequest{Tx: raw, Type: abci.CHECK_TX_TYPE_CHECK})
	require.NoError(t, e)
	checkUS := time.Since(start).Microseconds()
	require.Zerof(t, check.Code, "%s CheckTx bytes=%d gas=%d %s", label, len(raw), gas, check.Log)
	require.LessOrEqual(t, gas, uint64(maxGas))
	require.LessOrEqual(t, len(raw), 900000)
	if recheck {
		// Reset the mempool sequence before asking Injective to recheck the same transaction.
		h.block()
		rc, err := h.CheckTx(&abci.CheckTxRequest{Tx: raw, Type: abci.CHECK_TX_TYPE_RECHECK})
		require.NoError(t, err)
		require.Zerof(t, rc.Code, "%s ReCheckTx %s", label, rc.Log)
	}
	h.propose([][]byte{raw})
	start = time.Now()
	r := h.block(raw).TxResults[0]
	us := time.Since(start).Microseconds()
	require.Zerof(t, r.Code, "%s execution gas=%d %s", label, r.GasUsed, r.Log)
	fee := sdkmath.NewIntFromUint64(gas).MulRaw(price)
	// The governance deposit also leaves the signing account when submitted.
	debit := fee
	if label == "proposal" {
		deposit := msgs[0].(*gov.MsgSubmitProposal).InitialDeposit
		debit = debit.Add(sdk.Coins(deposit).AmountOf("inj"))
	}
	require.Equal(t, debit.String(), before.Sub(h.balance("inj")).String(), label)
	fmt.Printf("TX %s\n", enc(t, map[string]any{
		"case": t.Name(), "name": label, "bytes": len(raw), "sim": info.GasUsed,
		"gas": r.GasUsed, "wanted": gas, "fee": fee.String(),
		"checkUS": checkUS, "commitUS": us,
	}))
}

func (h *host) open() {
	d, e := db.NewDB("application", db.GoLevelDBBackend, h.home+"/data")
	require.NoError(h.t, e)
	opts := sims.AppOptionsMap{"home": h.home, "chain-id": chain, "minimum-gas-prices": fmt.Sprintf("%dinj", price), "pruning": "nothing"}
	options := []func(*baseapp.BaseApp){baseapp.SetChainID(chain)}
	if h.home == "restart" || h.home == "restored" {
		store, err := snapshots.NewStore(db.NewMemDB(), h.home+"/snapshots")
		require.NoError(h.t, err)
		options = append(options, baseapp.SetSnapshot(store, snapshottypes.NewSnapshotOptions(1000, 1)))
	}
	h.InjectiveApp = app.NewInjectiveApp(log.NewNopLogger(), d, nil, true, opts, options...)
}

func setup(t *testing.T, n int, hybrid, migration bool) *host {
	sdk.DefaultBondDenom = "inj"
	h := &host{t: t, home: t.TempDir(), hybrid: hybrid}
	require.NoError(t, json.Unmarshal(read(t, fmt.Sprintf("fixtures/%d.json", n)), &h.f))
	f := h.f
	require.Equal(t, signer().String(), f.Address)
	h.now = f.Time
	if migration {
		h.home = "restart"
	}
	h.open()
	t.Cleanup(func() { require.NoError(t, h.Close()) })
	p, e := mock.NewPV().GetPubKey()
	require.NoError(t, e)
	h.val = abci.Validator{Address: p.Address(), Power: 1}
	vals := tm.NewValidatorSet([]*tm.Validator{tm.NewValidator(p, 1)})
	a := auth.NewBaseAccount(signer(), key().PubKey(), 0, 0)
	bal := bank.Balance{Address: f.Address, Coins: sdk.NewCoins(
		sdk.NewCoin("inj", sdkmath.NewIntWithDecimal(100000, 18)),
		sdk.NewInt64Coin("stake", 10000000000),
	)}
	genesis, e := sims.GenesisStateWithValSet(h.AppCodec(), app.NewDefaultGenesisState(), vals, []auth.GenesisAccount{a}, bal)
	require.NoError(t, e)
	snap := os.Getenv("INJECTIVE_SNAPSHOT") + "/"
	genesis["txfees"] = read(t, snap+"txfees-params.json")
	var govGenesis gov.GenesisState
	h.AppCodec().MustUnmarshalJSON(genesis["gov"], &govGenesis)
	var govSnapshot struct{ Params json.RawMessage }
	require.NoError(t, json.Unmarshal(read(t, snap+"gov-params.json"), &govSnapshot))
	h.AppCodec().MustUnmarshalJSON(govSnapshot.Params, govGenesis.Params)
	if govGenesis.Params.ExpeditedMinDeposit[0].Amount.Equal(govGenesis.Params.MinDeposit[0].Amount) {
		govGenesis.Params.ExpeditedMinDeposit[0].Amount = govGenesis.Params.MinDeposit[0].Amount.AddRaw(1)
	}
	genesis["gov"] = h.AppCodec().MustMarshalJSON(&govGenesis)
	// Match the archived testnet block budget. The pinned fork also
	// requires a strictly higher expedited deposit than the regular one.
	params := app.DefaultConsensusParams
	params.Block.MaxBytes = maxBlockBytes
	params.Block.MaxGas = blockGas
	params.Evidence.MaxBytes = 1048576
	params.Evidence.MaxAgeNumBlocks = 100000
	params.Evidence.MaxAgeDuration = 48 * time.Hour
	_, e = h.InitChain(&abci.InitChainRequest{ChainId: chain, Time: h.now, ConsensusParams: params, AppStateBytes: enc(t, genesis)})
	require.NoError(t, e)
	ctx := h.NewContextLegacy(false, cmt.Header{Height: 1, ChainID: chain, Time: h.now})
	require.EqualValues(t, maxGas, h.TxFeesKeeper.GetParams(ctx).MaxGasWantedPerTx)
	cons := sdk.ConsAddress(p.Address())
	require.NoError(t, h.SlashingKeeper.SetValidatorSigningInfo(ctx, cons, slash.NewValidatorSigningInfo(cons, 0, 0, time.Time{}, false, 0)))
	ck := h.IBCKeeper.ClientKeeper
	ck.SetParams(ctx, ct.Params{AllowedClients: []string{wt.Wasm, lc.ModuleName, "07-tendermint", "09-localhost"}})
	h.authority = auth.NewModuleAddress("gov").String()
	if hybrid {
		h.id = wt.Wasm + "-0"
		store := func(tag string) []byte {
			code := read(t, os.Getenv("HYBRID_WASM")+"/"+tag+".wasm")
			msg := wt.NewMsgStoreCode(h.authority, code)
			require.NoError(t, msg.ValidateBasic())
			res, e := h.IBCWasmKeeper.StoreCode(ctx, msg)
			require.NoError(t, e)
			sum := sha256.Sum256(code)
			require.Equal(t, sum[:], []byte(res.Checksum))
			return res.Checksum
		}
		if migration {
			h.v1 = store("v1")
		} else {
			h.v2 = store("v2")
		}
	} else {
		h.id = ck.GenerateClientIdentifier(ctx, lc.ModuleName)
		var client lc.ClientState
		var consensus lc.ConsensusState
		require.NoError(t, client.Unmarshal(f.Client))
		require.NoError(t, consensus.Unmarshal(f.Consensus))
		_, _, e := lc.InitializeFromTrustedCheckpoint(ctx, h.AppCodec(), ck.ClientStore(ctx, h.id), &client, &consensus, []byte(f.Bootstrap))
		require.NoError(t, e)
	}
	// The comparison starts with a seeded, open ICS-20 channel.
	if f.Epoch == 0 {
		cp := conn.NewCounterparty("07-tendermint-0", "connection-0", commitment.NewMerklePrefix([]byte("ibc")))
		h.IBCKeeper.ConnectionKeeper.SetConnection(ctx, "connection-0", conn.NewConnectionEnd(conn.OPEN, h.id, cp, conn.GetCompatibleVersions(), 0))
		k := h.IBCKeeper.ChannelKeeper
		channel := ch.NewChannel(ch.OPEN, ch.UNORDERED,
			ch.NewCounterparty("transfer", "channel-0"), []string{"connection-0"}, transfer.Version)
		k.SetChannel(ctx, "transfer", "channel-0", channel)
		k.SetNextSequenceSend(ctx, "transfer", "channel-0", 1)
		k.SetNextSequenceRecv(ctx, "transfer", "channel-0", 1)
		k.SetNextSequenceAck(ctx, "transfer", "channel-0", 1)
		name := path.ChannelCapabilityPath("transfer", "channel-0")
		cap, e := h.ScopedIBCKeeper.NewCapability(ctx, name)
		require.NoError(t, e)
		require.NoError(t, h.ScopedTransferKeeper.ClaimCapability(ctx, cap, name))
	}
	h.block()
	if hybrid {
		sum := h.v2
		if migration {
			sum = h.v1
		}
		root := make([]byte, 32)
		initHeight := uint64(100)
		if f.Height != 0 {
			root = f.Root
			initHeight = f.Height
		}
		data := enc(t, map[string]any{"host": []any{make([]byte, 32), 0}, "root": root, "lanes": []any{}})
		msg, e := ct.NewMsgCreateClient(wt.NewClientState(f.Initial, sum, ct.NewHeight(0, initHeight)), &wt.ConsensusState{Data: data}, f.Address)
		require.NoError(t, e)
		h.send("bootstrap", msg)
	}
	require.Equal(t, exported.Active, ck.GetClientStatus(h.context(), h.client(), h.id))
	return h
}
