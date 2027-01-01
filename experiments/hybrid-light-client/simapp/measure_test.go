package simapp

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"slices"
	"testing"
	"time"

	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	"github.com/stretchr/testify/require"
)

type result struct {
	counters
	Gas          uint64
	P50us, P95us int64
}

type measurement struct {
	Name                                     string
	NativeBytes, HybridBytes                 int
	NativeVerify, HybridVerify, HybridUpdate result
}

const repetitions = 100

// Rotate the order to reduce drift. Each measurement gets a fresh cache
// over the same checkpoint. Never commit, even on successful updates.
func (a *app) measure(t *testing.T, name, id string, nativeBytes int, data []byte, native func(sdk.Context) error) measurement {
	t.Helper()
	msg := &wt.ClientMessage{Data: data}
	m := measurement{Name: name, NativeBytes: nativeBytes, HybridBytes: len(data)}
	runs := []struct {
		call   func(sdk.Context) error
		result *result
		times  []time.Duration
	}{
		{native, &m.NativeVerify, nil},
		{func(ctx sdk.Context) error { return a.module.VerifyClientMessage(ctx, id, msg) }, &m.HybridVerify, nil},
		{func(ctx sdk.Context) error { return a.clients.UpdateClient(ctx, id, msg) }, &m.HybridUpdate, nil},
	}
	for i := 0; i <= repetitions; i++ {
		for offset := range runs {
			r := &runs[(i+offset)%len(runs)]
			ctx, _ := a.trial()
			start := time.Now()
			err := r.call(ctx)
			elapsed := time.Since(start)
			require.NoError(t, err, name)
			measured := result{counters: a.stats, Gas: ctx.GasMeter().GasConsumed()}
			if i == 0 {
				*r.result = measured
				continue
			}
			require.Equal(t, *r.result, measured, "gas or query count changed for %s", name)
			r.times = append(r.times, elapsed)
		}
	}
	for _, r := range runs {
		slices.Sort(r.times)
		r.result.P50us = r.times[(repetitions*50+99)/100-1].Microseconds()
		r.result.P95us = r.times[(repetitions*95+99)/100-1].Microseconds()
	}
	require.Equal(t, 1, m.HybridVerify.Queries)
	require.Greater(t, m.HybridVerify.Gas, m.HybridVerify.QueryGas)
	require.Equal(t, m.HybridVerify.counters, m.HybridUpdate.counters)
	return m
}

func TestMeasurements(t *testing.T) {
	path := os.Getenv("HYBRID_REPORT")
	if path == "" {
		t.Skip("set HYBRID_REPORT to write a benchmark report")
	}
	a := newApp(t)
	code := a.store(t, "v2")
	var rows []measurement
	for _, s := range samples(t) {
		id := a.create(t, code, s.start.Height, s.start.initial(t), s.start.Hash)
		opening, err := core.EncodeBlockOpening(s.raw)
		require.NoError(t, err)
		for _, data := range [][]byte{s.raw, opening} {
			name := s.name
			if data[0] == 0x86 {
				name += "-opening"
			}
			rows = append(rows, a.measure(t, name, id, len(data), stage(t, data), func(ctx sdk.Context) error { return s.start.native(ctx, data) }))
		}
	}
	for _, epoch := range []int{661, 671} {
		s := loadStake(t, epoch)
		id := a.create(t, code, s.anchor.Epoch, s.initial, unhex(t, s.anchor.ProtocolParametersHash))
		rows = append(rows, a.measure(t, fmt.Sprintf("stake-%d", epoch), id, len(s.raw), certMsg(t, s.projected), s.native))
	}
	report := map[string]any{
		"go": runtime.Version(), "os": runtime.GOOS, "arch": runtime.GOARCH, "gomaxprocs": runtime.GOMAXPROCS(0),
		"contract_sha256": hex.EncodeToString(code), "repetitions": repetitions, "results": rows,
	}
	raw, err := json.MarshalIndent(report, "", "  ")
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, append(raw, '\n'), 0644))
}
