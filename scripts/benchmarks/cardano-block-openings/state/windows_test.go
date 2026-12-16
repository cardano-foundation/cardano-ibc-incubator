package state

import (
	"bufio"
	"compress/gzip"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/stretchr/testify/require"
)

type openingSizes struct {
	epoch, height, full, opening, header, poolCertificates int
}

func readOpeningSizes(t *testing.T) []openingSizes {
	f, err := os.Open(filepath.Join(os.Getenv("OPENING_TESTDATA"), "mainnet-openings.csv.gz"))
	require.NoError(t, err)
	defer f.Close()
	gz, err := gzip.NewReader(f)
	require.NoError(t, err)
	defer gz.Close()
	scan := bufio.NewScanner(gz)
	require.True(t, scan.Scan())
	require.Equal(t, "epoch,height,full,opening,header,pool_certificates", scan.Text())
	var rows []openingSizes
	for scan.Scan() {
		var r openingSizes
		_, err := fmt.Sscanf(scan.Text(), "%d,%d,%d,%d,%d,%d",
			&r.epoch, &r.height, &r.full, &r.opening, &r.header, &r.poolCertificates)
		require.NoError(t, err)
		require.Positive(t, r.header)
		require.LessOrEqual(t, r.header, MaxHeaderCBORBytes)
		require.GreaterOrEqual(t, r.full, r.header)
		require.GreaterOrEqual(t, r.opening, r.header)
		require.LessOrEqual(t, r.opening, MaxBlockCBORBytes)
		require.LessOrEqual(t, r.full, MaxBlockCBORBytes)
		// Larger certificate batches require continuation steps in BuildObservationPlan.
		require.LessOrEqual(t, r.poolCertificates, maxCertificatesPerStep)
		if len(rows) > 0 && rows[len(rows)-1].epoch == r.epoch {
			require.Equal(t, rows[len(rows)-1].height+1, r.height)
		}
		rows = append(rows, r)
	}
	require.NoError(t, scan.Err())
	return rows
}

type openingCost struct {
	bytes, gas uint64
	steps      int
}

// Only witness lengths enter the packing functions. Price both representations
// at the same rates to isolate the effect of changing the wire bytes.
func openingWindow(t *testing.T, rows []openingSizes, bodies int, selected bool, buf []byte) openingCost {
	var cost openingCost
	var witnesses [MaxHeaderBlocks]ProbabilisticBlock
	var blocks [MaxHeaderBlocks]*ProbabilisticBlock
	for i, r := range rows {
		block := &witnesses[i]
		if i >= bodies {
			block.HeaderCbor = buf[:r.header]
		} else if selected {
			block.BlockCbor = buf[:r.opening]
		} else {
			block.BlockCbor = buf[:r.full]
		}
		cost.bytes += uint64(len(block.BlockCbor) + len(block.HeaderCbor))
		cost.gas += blockWitnessWorkGas(block)
		blocks[i] = block
	}
	for remaining := blocks[:len(rows)]; len(remaining) > 0; cost.steps++ {
		n, err := observationBlockBatchCount(remaining, maxObservationBlocksPerStep)
		if err != nil {
			t.Fatal(err)
		}
		remaining = remaining[n:]
	}
	return cost
}

func (total *openingCost) add(window openingCost) {
	total.bytes += window.bytes
	total.gas += window.gas
	total.steps += window.steps
}

func compareOpeningWindows(t *testing.T, rows []openingSizes, bodies, headers int) {
	buf := make([]byte, MaxBlockCBORBytes)
	var full, opening openingCost
	var savings, disjointBodies []float64
	fewer, more, nextBody := 0, 0, 0
	// Slide by one block. Never bridge the gap between sampled days.
	width := bodies + headers
	for i := 0; i+width <= len(rows); i++ {
		window := rows[i : i+width]
		if window[0].epoch != window[width-1].epoch {
			continue
		}
		a := openingWindow(t, window, bodies, false, buf)
		b := openingWindow(t, window, bodies, true, buf)
		if b.steps > a.steps {
			more++
		}
		if b.steps < a.steps {
			fewer++
		}
		saved := 100 * (float64(a.bytes) - float64(b.bytes)) / float64(a.bytes)
		savings = append(savings, saved)
		// Also model catch-up where the previous anchor becomes the trusted
		// height. Only the descendant headers can recur in the next window.
		if bodies > 1 && i >= nextBody {
			disjointBodies = append(disjointBodies, saved)
			nextBody = i + bodies
		}
		full.add(a)
		opening.add(b)
	}
	require.NotEmpty(t, savings)
	slices.Sort(savings)
	n := len(savings)
	avg := func(total uint64) float64 { return float64(total) / float64(n) }
	t.Logf("bodies=%d headers=%d windows=%d mean_bytes=%.0f->%.0f saved_p10/p50/p90=%.2f/%.2f/%.2f%% mean_projected_gas=%d->%d mean_append_steps=%.3f->%.3f fewer_steps=%d more_steps=%d",
		bodies, headers, n, avg(full.bytes), avg(opening.bytes), savings[n/10], savings[n/2], savings[n*9/10],
		full.gas/uint64(n), opening.gas/uint64(n), avg(uint64(full.steps)), avg(uint64(opening.steps)), fewer, more)
	if len(disjointBodies) > 0 {
		slices.Sort(disjointBodies)
		t.Logf("catch_up_windows=%d median_saved=%.2f%%", len(disjointBodies), disjointBodies[len(disjointBodies)/2])
	}
}

func reportMainnetOpenings(t *testing.T, rows []openingSizes) {
	var pool, small, full, opening int
	for _, r := range rows {
		full += r.full
		opening += r.opening
		if r.poolCertificates > 0 {
			pool++
		}
		if r.full <= r.opening {
			small++
		}
	}
	t.Logf("blocks=%d pool=%d no_gain=%d bytes=%d->%d saved=%.2f%%",
		len(rows), pool, small, full, opening, 100*float64(full-opening)/float64(full))
	if len(rows) == 12919 {
		require.Equal(t, 4, pool)
		require.Equal(t, 1599, small)
		require.Equal(t, 149244086, full)
		require.Equal(t, 92870946, opening)
	}
	compareOpeningWindows(t, rows, 1, DefaultThresholdDepth)
	compareOpeningWindows(t, rows, MaxBridgeBlocks+1, MaxHeaderBlocks-MaxBridgeBlocks-1)
}

func TestMainnetOpeningWindows(t *testing.T) {
	rows := readOpeningSizes(t)
	require.Len(t, rows, 12919)
	for end := 0; end < len(rows); {
		start := end
		epoch := rows[start].epoch
		for end < len(rows) && rows[end].epoch == epoch {
			end++
		}
		t.Run(fmt.Sprintf("epoch-%d", epoch), func(t *testing.T) {
			reportMainnetOpenings(t, rows[start:end])
		})
	}
	t.Run("all", func(t *testing.T) { reportMainnetOpenings(t, rows) })
}
