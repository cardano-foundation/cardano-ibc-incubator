package probabilisticcore

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/stretchr/testify/require"
)

type mainnetOpening struct {
	full, opening []byte
}

// Each sample is the first 24 hours of an epoch. Pin the concatenation of
// four uncompressed immutable files, independent of their archive encoding.
func mainnetOpenings(tb testing.TB, gateway bool) []mainnetOpening {
	tb.Helper()
	dir := os.Getenv("CARDANO_MAINNET_CHUNKS")
	if dir == "" {
		tb.Skip("set CARDANO_MAINNET_CHUNKS to the directory of mainnet .chunk files")
	}
	var blocks []mainnetOpening
	var sizes bytes.Buffer
	fmt.Fprintln(&sizes, "epoch,height,full,opening,header,pool_certificates")
	for _, sample := range []struct {
		epoch, first int
		digest       string
	}{
		{600, 8048, "9025f4367c56e0bbb399482d88716430384192499d02b516c65ee5e511384a62"},
		{625, 8548, "68e528f0ee7dc2105fc38e28a518e102f96f5c6b2d421f68a383a09547f8a2a8"},
		{650, 9048, "95a98833cf3d575eccb82d8687705127d3275b980bfa11a3225228e0df5859ba"},
	} {
		hash := sha256.New()
		var height, slot uint64
		var prev string
		for chunk := sample.first; chunk < sample.first+4; chunk++ {
			data, err := os.ReadFile(filepath.Join(dir, fmt.Sprintf("%05d.chunk", chunk)))
			require.NoError(tb, err)
			hash.Write(data)
			start := len(blocks)
			for len(data) > 0 {
				// Immutable storage wraps each original block as [era, block].
				var record struct {
					cbor.StructAsArray
					Era   uint
					Block cbor.RawMessage
				}
				data, err = rawBlockDecMode.UnmarshalFirst(data, &record)
				require.NoError(tb, err)
				require.Equal(tb, uint(7), record.Era)
				opening, h, certs := measureOpening(tb, record.Block)
				require.Equal(tb, uint64(chunk), h.SlotNumber()/21600)
				if prev != "" {
					require.Equal(tb, height+1, h.BlockNumber())
					require.Greater(tb, h.SlotNumber(), slot)
					require.Equal(tb, prev, HeaderPrevHash(h))
				}
				height, slot, prev = h.BlockNumber(), h.SlotNumber(), h.Hash().String()
				fmt.Fprintf(&sizes, "%d,%d,%d,%d,%d,%d\n",
					sample.epoch, height, len(record.Block), len(opening), len(h.Cbor()), certs)
				blocks = append(blocks, mainnetOpening{record.Block, opening})
			}
			if gateway {
				checkGateway(tb, blocks[start:])
			}
		}
		require.Equal(tb, sample.digest, fmt.Sprintf("%x", hash.Sum(nil)))
	}
	path := filepath.Join(os.Getenv("OPENING_TESTDATA"), "mainnet-openings.csv")
	if os.Getenv("UPDATE_OPENING_SIZES") == "1" {
		var compressed bytes.Buffer
		w := gzip.NewWriter(&compressed)
		_, err := w.Write(sizes.Bytes())
		require.NoError(tb, err)
		require.NoError(tb, w.Close())
		require.NoError(tb, os.WriteFile(path+".gz", compressed.Bytes(), 0644))
	}
	if !bytes.Equal(readOpeningGzip(tb, path), sizes.Bytes()) {
		tb.Fatal("mainnet witness sizes differ from testdata/mainnet-openings.csv.gz")
	}
	return blocks
}

// Check one immutable chunk per Node invocation, preserving the original bytes.
func checkGateway(tb testing.TB, blocks []mainnetOpening) {
	tb.Helper()
	raw := make([][]byte, len(blocks))
	for i, block := range blocks {
		raw[i] = block.full
	}
	input, err := json.Marshal(raw)
	require.NoError(tb, err)
	cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "../../tests/injective-probabilistic-lifecycle/encode-openings.cjs")
	cmd.Dir = "../../cardano/gateway"
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stderr = os.Stderr
	output, err := cmd.Output()
	require.NoError(tb, err)
	var actual [][]byte
	require.NoError(tb, json.Unmarshal(output, &actual))
	require.Len(tb, actual, len(blocks))
	for i, block := range blocks {
		require.Equal(tb, block.opening, actual[i])
	}
}

func TestMainnetBlockOpenings(t *testing.T) {
	blocks := mainnetOpenings(t, false)
	for _, block := range blocks {
		compareOpening(t, block.full, block.opening)
	}
	t.Logf("checked %d mainnet blocks", len(blocks))
}

func TestMainnetGatewayOpenings(t *testing.T) {
	blocks := mainnetOpenings(t, true)
	for _, block := range blocks {
		compareOpening(t, block.full, block.opening)
	}
	t.Logf("checked %d Gateway openings", len(blocks))
}

// One iteration receives all three days. Build the witnesses outside the timer.
func BenchmarkMainnetBlockOpenings(b *testing.B) {
	blocks := mainnetOpenings(b, false)
	for _, mode := range []string{"full", "full-once", "opening"} {
		b.Run(mode, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				for _, block := range blocks {
					var err error
					if mode == "opening" {
						_, err = DecodeBlockOpening(block.opening)
					} else {
						err = inspectFullBlock(block.full, mode == "full")
					}
					if err != nil {
						b.Fatal(err)
					}
				}
			}
			b.ReportMetric(float64(len(blocks)), "blocks/op")
		})
	}
}
