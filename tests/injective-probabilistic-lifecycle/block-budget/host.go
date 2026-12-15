// Copied only into the local benchmark build of cmd/injectived.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"syscall"
	"time"

	injective "github.com/InjectiveLabs/injective-core/injective-chain/app"
	abciserver "github.com/cometbft/cometbft/abci/server"
	abci "github.com/cometbft/cometbft/abci/types"
	"github.com/cosmos/cosmos-sdk/server"
	servertypes "github.com/cosmos/cosmos-sdk/server/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/skip-mev/block-sdk/v2/abci/checktx"
	"github.com/skip-mev/block-sdk/v2/block"
	"github.com/skip-mev/block-sdk/v2/block/utils"
)

func runBlockBudget(app servertypes.Application) error {
	if socket := os.Getenv("BLOCK_BUDGET_SOCKET"); socket != "" {
		srv, err := abciserver.NewServer("unix://"+socket, "socket", server.NewCometABCIWrapper(app))
		if err != nil {
			return err
		}
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
		defer signal.Stop(stop)
		if err := srv.Start(); err != nil {
			return err
		}
		<-stop
		return srv.Stop()
	}

	raw, err := os.ReadFile(os.Getenv("BLOCK_BUDGET_REQUEST"))
	if err != nil {
		return err
	}
	var request abci.FinalizeBlockRequest
	if err := json.Unmarshal(raw, &request); err != nil {
		return err
	}
	if phase := os.Getenv("MITHRIL_BENCH_PHASE"); phase != "" {
		return measureCertificate(app, &request, phase)
	}
	start := time.Now()
	result, err := app.FinalizeBlock(&request)
	executed := time.Now()
	if err != nil {
		return err
	}
	if _, err := app.Commit(); err != nil {
		return err
	}
	committed := time.Now()
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		return err
	}
	peak := usage.Maxrss
	if runtime.GOOS == "linux" {
		peak *= 1024 // Darwin reports bytes and Linux reports KiB.
	}
	if len(result.TxResults) != len(request.Txs) || len(result.TxResults) == 0 {
		return fmt.Errorf("expected %d transaction results, got %d", len(request.Txs), len(result.TxResults))
	}
	var gas, wanted, size int64
	for i, tx := range result.TxResults {
		if tx.Code != 0 {
			return fmt.Errorf("transaction %d failed: %s", i, tx.Log)
		}
		gas += tx.GasUsed
		wanted += tx.GasWanted
		size += int64(len(request.Txs[i]))
	}
	output, err := os.Create(os.Getenv("BLOCK_BUDGET_RESULT"))
	if err != nil {
		return err
	}
	defer output.Close()
	return json.NewEncoder(output).Encode(map[string]any{
		"height": request.Height, "transactions": len(request.Txs), "signed_tx_bytes": size,
		"gas_used": gas, "gas_wanted": wanted, "app_hash": fmt.Sprintf("%x", result.AppHash),
		"finalize_ns": executed.Sub(start).Nanoseconds(), "commit_ns": committed.Sub(executed).Nanoseconds(),
		"total_ns": committed.Sub(start).Nanoseconds(), "process_peak_rss_bytes": peak,
	})
}

// Simulation bypasses Injective's admission decoder. Recreate the pinned
// CheckTx handler after setup so a recheck can miss the cache while keeping
// the transaction in the same mempool. Count only the measured calls.
type decoderStats struct {
	lookups int
	misses  int
}

func prepareAdmissionDecoder(app *injective.InjectiveApp, tx []byte, warm bool) (*decoderStats, error) {
	pool, ok := app.Mempool().(block.Mempool)
	if !ok {
		return nil, fmt.Errorf("expected Injective's laned mempool")
	}
	var stats decoderStats
	decode := app.TxConfig().TxDecoder()
	cache, err := utils.NewDefaultCacheTxDecoder(func(raw []byte) (sdk.Tx, error) {
		stats.misses++
		return decode(raw)
	})
	if err != nil {
		return nil, err
	}
	cached := cache.TxDecoder()
	if warm {
		if _, err := cached(tx); err != nil {
			return nil, err
		}
		stats.misses = 0
	}
	handler := checktx.NewMempoolParityCheckTx(app.Logger(), pool, func(raw []byte) (sdk.Tx, error) {
		stats.lookups++
		return cached(raw)
	}, app.BaseApp.CheckTx, app.BaseApp)
	app.SetCheckTx(handler.CheckTx())
	return &stats, nil
}

func measureCertificate(app servertypes.Application, req *abci.FinalizeBlockRequest, phase string) error {
	if len(req.Txs) != 1 {
		return fmt.Errorf("certificate benchmark requires one transaction")
	}
	tx := req.Txs[0]
	simulate := func() (int64, error) {
		res, err := app.Query(context.Background(), &abci.QueryRequest{Path: "/app/simulate", Data: tx})
		if err != nil {
			return 0, err
		}
		if res.Code != 0 {
			return 0, fmt.Errorf("simulation: %s", res.Log)
		}
		var result struct {
			GasInfo struct {
				GasUsed string `json:"gas_used"`
			} `json:"gas_info"`
		}
		if err := json.Unmarshal(res.Value, &result); err != nil {
			return 0, err
		}
		return strconv.ParseInt(result.GasInfo.GasUsed, 10, 64)
	}
	if phase == "recheck" {
		// Injective rechecks only transactions present in this process's
		// mempool. Admission and the empty commit are outside the measurement.
		admitted, err := app.CheckTx(&abci.CheckTxRequest{Tx: tx, Type: abci.CHECK_TX_TYPE_CHECK})
		if err != nil {
			return err
		}
		if admitted.Code != 0 {
			return fmt.Errorf("admit before recheck: %s", admitted.Log)
		}
		empty := &abci.FinalizeBlockRequest{Height: req.Height, Time: req.Time, Hash: req.Hash, DecidedLastCommit: req.DecidedLastCommit}
		if _, err := app.FinalizeBlock(empty); err != nil {
			return err
		}
		if _, err := app.Commit(); err != nil {
			return err
		}
	}
	warm := os.Getenv("MITHRIL_BENCH_WARM") == "1"
	admission := phase == "check" || phase == "recheck"
	host, ok := app.(*injective.InjectiveApp)
	if !ok {
		return fmt.Errorf("expected InjectiveApp, got %T", app)
	}
	stats, err := prepareAdmissionDecoder(host, tx, admission && warm)
	if err != nil {
		return err
	}
	if !admission && warm {
		if _, err := simulate(); err != nil {
			return err
		}
	}
	var before, after syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &before); err != nil {
		return err
	}
	start := time.Now()
	var gas int64
	var hash string
	switch phase {
	case "simulate":
		used, err := simulate()
		if err != nil {
			return err
		}
		gas = used
	case "check", "recheck":
		kind := abci.CHECK_TX_TYPE_CHECK
		if phase == "recheck" {
			kind = abci.CHECK_TX_TYPE_RECHECK
		}
		result, err := app.CheckTx(&abci.CheckTxRequest{Tx: tx, Type: kind})
		if err != nil {
			return err
		}
		if result.Code != 0 {
			return fmt.Errorf("%s: %s", phase, result.Log)
		}
		gas = result.GasUsed
	case "commit":
		result, err := app.FinalizeBlock(req)
		if err != nil {
			return err
		}
		if len(result.TxResults) != 1 {
			return fmt.Errorf("missing certificate transaction result")
		}
		outcome := result.TxResults[0]
		if outcome.Code != 0 {
			return fmt.Errorf("finalize: %s", outcome.Log)
		}
		if _, err := app.Commit(); err != nil {
			return err
		}
		gas, hash = outcome.GasUsed, fmt.Sprintf("%x", result.AppHash)
	default:
		return fmt.Errorf("unknown certificate benchmark phase %q", phase)
	}
	elapsed := time.Since(start)
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &after); err != nil {
		return err
	}
	setupPeak, peak := before.Maxrss, after.Maxrss
	if runtime.GOOS == "linux" {
		setupPeak *= 1024
		peak *= 1024
	}
	data, err := json.Marshal(map[string]any{
		"gas": gas, "elapsed_ns": elapsed.Nanoseconds(), "app_hash": hash,
		"decoder_lookups": stats.lookups, "decoder_misses": stats.misses,
		"setup_peak_rss_bytes":   setupPeak,
		"cpu_ns":                 after.Utime.Nano() - before.Utime.Nano() + after.Stime.Nano() - before.Stime.Nano(),
		"process_peak_rss_bytes": peak, "signed_bytes": len(tx),
	})
	if err != nil {
		return err
	}
	return os.WriteFile(os.Getenv("BLOCK_BUDGET_RESULT"), data, 0600)
}
