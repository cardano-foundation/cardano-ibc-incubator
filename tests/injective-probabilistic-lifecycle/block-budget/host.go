// Copied only into the local benchmark build of cmd/injectived.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"syscall"
	"time"

	abciserver "github.com/cometbft/cometbft/abci/server"
	abci "github.com/cometbft/cometbft/abci/types"
	"github.com/cosmos/cosmos-sdk/server"
	servertypes "github.com/cosmos/cosmos-sdk/server/types"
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
