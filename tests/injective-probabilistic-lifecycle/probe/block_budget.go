package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	sdkmath "cosmossdk.io/math"
	injcodec "github.com/InjectiveLabs/injective-core/injective-chain/codec/types"
	"github.com/InjectiveLabs/injective-core/injective-chain/crypto/ethsecp256k1"
	lc "github.com/InjectiveLabs/injective-core/injective-chain/modules/cardano-probabilistic-light-client"
	state "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	abcicli "github.com/cometbft/cometbft/abci/client"
	abci "github.com/cometbft/cometbft/abci/types"
	cmt "github.com/cometbft/cometbft/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	genutiltypes "github.com/cosmos/cosmos-sdk/x/genutil/types"
	clienttypes "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	channeltypes "github.com/cosmos/ibc-go/v8/modules/core/04-channel/types"
	commitmenttypes "github.com/cosmos/ibc-go/v8/modules/core/23-commitment/types"
)

func budgetPlan(encoding injcodec.EncodingConfig, key *ethsecp256k1.PrivKey, address string) {
	dir := os.Args[2]
	genesis, err := genutiltypes.AppGenesisFromFile(filepath.Join(dir, "seed/config/genesis.json"))
	must(err)
	must(genesis.ValidateAndComplete())
	client := abcicli.NewSocketClient("unix://"+os.Getenv("BLOCK_BUDGET_SOCKET"), true)
	must(client.Start())
	defer client.Stop()
	params := genesis.Consensus.Params.ToProto()
	init, err := client.InitChain(context.Background(), &abci.InitChainRequest{Time: genesis.GenesisTime, ChainId: genesis.ChainID, InitialHeight: genesis.InitialHeight, ConsensusParams: &params, AppStateBytes: genesis.AppState})
	must(err)
	d := boundedDriver{client: client, encoding: encoding, key: key, address: address, fullAdmission: true, validators: init.Validators, now: genesis.GenesisTime, output: filepath.Join(dir, "setup-transactions.json")}
	d.block()
	if os.Args[1] == "certificate-plan" {
		cert, err := os.ReadFile(filepath.Join(dir, "certificate.json"))
		must(err)
		msg, err := clienttypes.NewMsgUpdateClient(lc.ModuleName+"-1", &lc.MithrilStakeCertificates{Certificates: []string{string(cert)}}, address)
		must(err)
		var fees struct {
			TxFees struct {
				Params struct {
					MaxGas uint64 `json:"max_gas_wanted_per_tx,string"`
				} `json:"params"`
			} `json:"txfees"`
		}
		must(json.Unmarshal(genesis.AppState, &fees))
		limit := fees.TxFees.Params.MaxGas
		if limit == 0 {
			panic("certificate benchmark needs a positive transaction gas limit")
		}
		tx := d.sign(msg, limit)
		write(filepath.Join(dir, "certificate.block.json"), d.nextBlock([][]byte{tx}))
		return
	}
	d.sendPrepared(dir, "channel-init")
	d.sendPrepared(dir, "channel-ack")

	const id = lc.ModuleName + "-0"
	var headers map[string]*lc.ProbabilisticHeader
	raw, err := os.ReadFile(filepath.Join(dir, "headers.json"))
	must(err)
	must(json.Unmarshal(raw, &headers))
	steps, _, err := lc.BuildObservationPlan(d.state(id), headers["baseline"], nil, 13, 1)
	must(err)
	var continuations []sdk.Msg
	for _, step := range steps {
		update, err := clienttypes.NewMsgUpdateClient(id, step, address)
		must(err)
		if step.ObservationChunk.Operation == state.ObservationContinueBody {
			continuations = append(continuations, update)
		} else if len(continuations) == 0 {
			d.send("stage-body", update)
		} else {
			break
		}
	}
	if len(continuations) != 2 {
		panic(fmt.Sprintf("expected two consecutive pool-certificate continuations, got %d", len(continuations)))
	}

	cert, err := os.ReadFile(filepath.Join(dir, "certificate.json"))
	must(err)
	mithril, err := clienttypes.NewMsgUpdateClient(lc.ModuleName+"-1", &lc.MithrilStakeCertificates{Certificates: []string{string(cert)}}, address)
	must(err)
	var packet channeltypes.MsgRecvPacket
	raw, err = os.ReadFile(filepath.Join(dir, "packet-966-1.json"))
	must(err)
	must(json.Unmarshal(raw, &packet))
	legacy := packet
	legacy.ProofCommitment = budgetJSONProof(packet.ProofCommitment)
	cases := []struct {
		name     string
		messages []sdk.Msg
		gas      uint64 // per signed transaction
	}{
		{"ordinary", nil, 0},
		{"mithril-661", []sdk.Msg{mithril}, 20_000_000},
		{"pool-continuations", continuations, 30_000_000},
		{"packet-protobuf", []sdk.Msg{&packet}, 2_000_000},
		{"packet-json", []sdk.Msg{&legacy}, 2_000_000},
	}

	accountReply := &authtypes.QueryAccountResponse{}
	d.query("/cosmos.auth.v1beta1.Query/Account", &authtypes.QueryAccountRequest{Address: address}, accountReply)
	var account sdk.AccountI
	must(encoding.InterfaceRegistry.UnpackAny(accountReply.Account, &account))
	// Use the same ordinary transfers in every block. Reserve room for each
	// workload under the captured block gas limit, including ante handling.
	const transferGas = 150_000
	transfer := banktypes.NewMsgSend(sdk.AccAddress(key.PubKey().Address()), sdk.AccAddress([]byte("block-budget-account")), sdk.NewCoins(sdk.NewCoin("inj", sdkmath.OneInt())))
	var ordinary [][]byte
	for i := uint64(0); i < uint64(params.Block.MaxGas)/transferGas; i++ {
		ordinary = append(ordinary, d.signAt(transfer, transferGas, account.GetAccountNumber(), account.GetSequence()+i))
	}
	for _, scenario := range cases {
		remaining := params.Block.MaxGas - int64(scenario.gas)*int64(len(scenario.messages))
		if remaining < transferGas {
			panic("insufficient block gas for ordinary traffic")
		}
		count := int(remaining / transferGas)
		txs := append([][]byte(nil), ordinary[:count]...)
		for _, msg := range scenario.messages {
			tx := d.signAt(msg, scenario.gas, account.GetAccountNumber(), account.GetSequence()+uint64(len(txs)))
			txs = append(txs, tx)
		}
		proposal := make(cmt.Txs, len(txs))
		for i, tx := range txs {
			proposal[i] = tx
		}
		if cmt.ComputeProtoSizeForTxs(proposal) > cmt.MaxDataBytes(params.Block.MaxBytes, 0, len(d.validators)) {
			panic("benchmark transactions exceed the captured block byte limit")
		}
		request := d.nextBlock(txs)
		admission, err := client.ProcessProposal(context.Background(), &abci.ProcessProposalRequest{
			Height: request.Height, Time: request.Time, Hash: request.Hash, Txs: txs, ProposedLastCommit: request.DecidedLastCommit,
		})
		must(err)
		if admission.Status != abci.PROCESS_PROPOSAL_STATUS_ACCEPT {
			panic(scenario.name + ": Injective rejected the block proposal")
		}
		write(filepath.Join(dir, scenario.name+".block.json"), request)
	}
}

func budgetJSONProof(wire []byte) []byte {
	var proof commitmenttypes.MerkleProof
	must(proof.Unmarshal(wire))
	exist := proof.Proofs[0].GetExist()
	var path []map[string]any
	for _, op := range exist.Path {
		path = append(path, map[string]any{"hash": op.Hash, "prefix": hex.EncodeToString(op.Prefix), "suffix": hex.EncodeToString(op.Suffix)})
	}
	raw, err := json.Marshal(map[string]any{"proofs": []any{map[string]any{"exist": map[string]any{"key": hex.EncodeToString(exist.Key), "value": hex.EncodeToString(exist.Value), "path": path}}}})
	must(err)
	return raw
}
