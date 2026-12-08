package probabilistic

import (
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"os"
	"testing"
	"time"

	"cosmossdk.io/log"
	sdkmath "cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	abci "github.com/cometbft/cometbft/abci/types"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	cmttypes "github.com/cometbft/cometbft/types"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/crypto/keys/ed25519"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	clienttypes "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	"github.com/cosmos/ibc-go/v8/testing/simapp"
	"github.com/stretchr/testify/require"
)

func TestMithrilGasAcrossSDKExecutionPaths(t *testing.T) {
	const smallBlock = 6_000_000
	for _, budget := range []uint64{36_000_000, 3_000_000, smallBlock} {
		t.Run(fmt.Sprint(budget), func(t *testing.T) {
			history := idleCheckpointHistory(t)
			history.Client.TrustingPeriod = 96 * time.Hour
			now := time.Unix(0, int64(history.Consensus.Timestamp)).Add(time.Minute)
			const chainID = "mithril-gas-1"
			const clientID = ModuleName + "-0"
			keys := []*secp256k1.PrivKey{secp256k1.GenPrivKey()}
			file, err := os.Open("../cardano-probabilistic-light-client-core/testdata/mithril/mainnet-epoch-671-certificate.json.gz")
			require.NoError(t, err)
			defer file.Close()
			reader, err := gzip.NewReader(file)
			require.NoError(t, err)
			defer reader.Close()
			raw, err := io.ReadAll(reader)
			require.NoError(t, err)
			var cert struct {
				AggregateVerificationKey string `json:"aggregate_verification_key"`
				Metadata                 struct {
					Parameters struct {
						K    uint64  `json:"k"`
						M    uint64  `json:"m"`
						PhiF float64 `json:"phi_f"`
					} `json:"parameters"`
				} `json:"metadata"`
			}
			require.NoError(t, json.Unmarshal(raw, &cert))
			parameters := cert.Metadata.Parameters
			parameterHash, err := mithril.ProtocolParametersHash(parameters.K, parameters.M, parameters.PhiF)
			require.NoError(t, err)
			app := simapp.NewSimApp(log.NewNopLogger(), dbm.NewMemDB(), nil, false,
				simtestutil.AppOptionsMap{flags.FlagHome: t.TempDir()}, baseapp.SetChainID(chainID))
			app.MountKVStores(map[string]*storetypes.KVStoreKey{ModuleName: SharedStoreKey})
			registerCapacityClient(app)
			t.Cleanup(func() { require.NoError(t, app.Close()) })
			app.SetInitChainer(func(ctx sdk.Context, request *abci.RequestInitChain) (*abci.ResponseInitChain, error) {
				response, err := app.InitChainer(ctx, request)
				if err != nil {

					return response, err
				}
				params := app.IBCKeeper.ClientKeeper.GetParams(ctx)
				params.AllowedClients = append(params.AllowedClients, ModuleName)
				app.IBCKeeper.ClientKeeper.SetParams(ctx, params)
				installed, _, err := initializeTrusted(t, ctx, app.AppCodec(), app.IBCKeeper.ClientKeeper.ClientStore(ctx, clientID), history.Client, history.Consensus)
				if err == nil {
					installed.MithrilEpoch = 671
					installed.MithrilAggregateVerificationKey = cert.AggregateVerificationKey
					installed.MithrilProtocolParametersHash = parameterHash
					setClientState(app.IBCKeeper.ClientKeeper.ClientStore(ctx, clientID), app.AppCodec(), installed)
				}
				return response, err
			})
			require.NoError(t, app.LoadLatestVersion())
			validator := cmttypes.NewMockPV()
			public, err := validator.GetPubKey()
			require.NoError(t, err)
			validators := cmttypes.NewValidatorSet([]*cmttypes.Validator{cmttypes.NewValidator(public, 1)})
			var accounts []authtypes.GenesisAccount
			var balances []banktypes.Balance
			for _, key := range keys {
				address := sdk.AccAddress(key.PubKey().Address())
				accounts = append(accounts, authtypes.NewBaseAccount(address, key.PubKey(), 0, 0))
				balances = append(balances, banktypes.Balance{Address: address.String(), Coins: sdk.NewCoins(sdk.NewCoin(sdk.DefaultBondDenom, sdkmath.NewInt(100_000_000_000_000)))})
			}
			genesis, err := simtestutil.GenesisStateWithValSet(app.AppCodec(), app.DefaultGenesis(), validators, accounts, balances...)
			require.NoError(t, err)
			encoded, err := json.Marshal(genesis)
			require.NoError(t, err)
			params := *simtestutil.DefaultConsensusParams
			if budget == smallBlock {
				block := *params.Block
				block.MaxGas = smallBlock
				params.Block = &block
			}
			_, err = app.InitChain(&abci.RequestInitChain{ChainId: chainID, Time: now, ConsensusParams: &params, AppStateBytes: encoded})
			require.NoError(t, err)
			_, err = app.FinalizeBlock(&abci.RequestFinalizeBlock{Height: 1, Time: now, NextValidatorsHash: validators.Hash()})
			require.NoError(t, err)
			_, err = app.Commit()
			require.NoError(t, err)
			context := func() sdk.Context {
				return app.NewContextLegacy(true, cmtproto.Header{ChainID: chainID, Height: app.LastBlockHeight(), Time: now})
			}
			clientStore := func() storetypes.KVStore { return app.IBCKeeper.ClientKeeper.ClientStore(context(), clientID) }

			before := recoveryStoreSnapshot(t, clientStore())
			address := sdk.AccAddress(keys[0].PubKey().Address())
			account := app.AccountKeeper.GetAccount(context(), address)
			message, err := clienttypes.NewMsgUpdateClient(clientID, &MithrilStakeCertificates{Certificates: []string{string(raw)}}, address.String())
			require.NoError(t, err)
			tx, err := simtestutil.GenSignedMockTx(rand.New(rand.NewSource(1)), app.TxConfig(), []sdk.Msg{message}, sdk.NewCoins(), budget, chainID, []uint64{account.GetAccountNumber()}, []uint64{account.GetSequence()}, keys[0])
			require.NoError(t, err)
			wire, err := app.TxConfig().TxEncoder()(tx)
			require.NoError(t, err)
			assertGas := func(path string, gas uint64) {
				t.Helper()
				t.Logf("%s gas=%d", path, gas)
				require.Greater(t, gas, uint64(11_000_000))
				require.Less(t, gas, uint64(16_000_000), "must verify once per execution")
			}
			var simulationGas uint64
			for i := 0; i < 2; i++ {
				gas, _, err := app.Simulate(wire)
				if budget == smallBlock {
					require.ErrorContains(t, err, "out of gas")
					require.Greater(t, gas.GasUsed, uint64(smallBlock))
					require.Equal(t, before, recoveryStoreSnapshot(t, clientStore()))
					continue
				}
				require.NoError(t, err)
				assertGas("simulation", gas.GasUsed)
				if i == 0 {
					simulationGas = gas.GasUsed
				} else {
					require.Equal(t, simulationGas, gas.GasUsed)
				}
			}
			if budget == 3_000_000 {
				// Reuse the same signed update. The last store write must fit too.
				block := *params.Block
				block.MaxGas = int64(simulationGas) - 1
				limited := params
				limited.Block = &block
				require.NoError(t, app.StoreConsensusParams(context(), limited))
				gas, _, err := app.Simulate(wire)
				require.ErrorContains(t, err, "Mithril certificate update")
				require.Greater(t, gas.GasUsed, uint64(block.MaxGas))
				require.Equal(t, before, recoveryStoreSnapshot(t, clientStore()))
				require.NoError(t, app.StoreConsensusParams(context(), params))
			}
			check, err := app.CheckTx(&abci.RequestCheckTx{Tx: wire, Type: abci.CheckTxType_New})
			require.NoError(t, err)
			if budget == 36_000_000 {
				require.Zero(t, check.Code, check.Log)
				assertGas("CheckTx", uint64(check.GasUsed))
			} else {
				require.Equal(t, uint32(11), check.Code, check.Log)
			}
			now = now.Add(time.Second)
			_, err = app.FinalizeBlock(&abci.RequestFinalizeBlock{Height: 2, Time: now, NextValidatorsHash: validators.Hash()})
			require.NoError(t, err)
			_, err = app.Commit()
			require.NoError(t, err)
			recheck, err := app.CheckTx(&abci.RequestCheckTx{Tx: wire, Type: abci.CheckTxType_Recheck})
			require.NoError(t, err)
			if budget == 36_000_000 {
				require.Zero(t, recheck.Code, recheck.Log)
				assertGas("ReCheckTx", uint64(recheck.GasUsed))
			} else {
				require.Equal(t, uint32(11), recheck.Code, recheck.Log)
			}
			now = now.Add(time.Second)
			result, err := app.FinalizeBlock(&abci.RequestFinalizeBlock{Height: 3, Time: now, NextValidatorsHash: validators.Hash(), Txs: [][]byte{wire}})
			require.NoError(t, err)
			require.Len(t, result.TxResults, 1)
			outcome := result.TxResults[0]
			_, err = app.Commit()
			require.NoError(t, err)
			if budget == 36_000_000 {
				require.Zero(t, outcome.Code, outcome.Log)
				assertGas("committed execution", uint64(outcome.GasUsed))
				client, found := getClientState(clientStore(), app.AppCodec())
				require.True(t, found)
				require.Equal(t, uint64(672), client.MithrilEpoch)
			} else {
				require.Equal(t, uint32(11), outcome.Code, outcome.Log)
				require.Equal(t, before, recoveryStoreSnapshot(t, clientStore()))
			}
		})
	}
}

// SDK default signature prices provide a reference for local verification timings.
func BenchmarkMithrilGasReference(b *testing.B) {
	msg := []byte("Mithril gas calibration")
	for _, c := range []struct {
		key cryptotypes.PrivKey
		gas uint64
	}{
		{ed25519.GenPrivKeyFromSecret(msg), authtypes.DefaultSigVerifyCostED25519},
		{secp256k1.GenPrivKeyFromSecret(msg), authtypes.DefaultSigVerifyCostSecp256k1},
	} {
		b.Run(c.key.Type(), func(b *testing.B) {
			pub := c.key.PubKey()
			sig, err := c.key.Sign(msg)
			require.NoError(b, err)
			for b.Loop() {
				if !pub.VerifySignature(msg, sig) {
					b.Fatal("signature rejected")
				}
			}
			b.ReportMetric(float64(c.gas), "gas/op")
		})
	}
}
