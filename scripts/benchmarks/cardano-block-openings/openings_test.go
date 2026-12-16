package probabilisticcore

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/stretchr/testify/require"
)

type openingFixture struct {
	Name string
	Raw  []byte
}

func readOpeningGzip(tb testing.TB, name string) []byte {
	tb.Helper()
	compressed, err := os.ReadFile(name + ".gz")
	require.NoError(tb, err)
	reader, err := gzip.NewReader(bytes.NewReader(compressed))
	require.NoError(tb, err)
	raw, err := io.ReadAll(reader)
	require.NoError(tb, err)
	require.NoError(tb, reader.Close())
	return raw
}

func openingFixtures(tb testing.TB) []openingFixture {
	tb.Helper()
	preprod, err := os.ReadFile("testdata/preprod-block-5183974.cbor")
	require.NoError(tb, err)
	fixtures := []openingFixture{
		{"mainnet-babbage", readBlockFixture(tb, "testdata/babbage_block.hex")},
		{"mainnet-conway", readBlockFixture(tb, "testdata/conway_block.hex")},
		{"preprod", preprod},
		{"preview", readOpeningGzip(tb, "testdata/preview-block-4846910.cbor")},
		{"host-state-validity", readBlockFixture(tb, "testdata/babbage_host_state_tx_validity_block.hex")},
	}
	var pallas []openingFixture
	require.NoError(tb, json.Unmarshal(readOpeningGzip(tb, filepath.Join(os.Getenv("OPENING_TESTDATA"), "pallas-blocks.json")), &pallas))
	require.Len(tb, pallas, 14)
	return append(fixtures, pallas...)
}

// The original receiver checked the body commitment in both the envelope
// and pool verifier. Measure a single check separately as a control.
func inspectFullBlock(raw []byte, precheck bool) error {
	if precheck {
		env, err := DecodeBlockEnvelope(raw)
		if err != nil {
			return err
		}
		if err := env.VerifyBodyCommitment(); err != nil {
			return err
		}
	}
	full, err := DecodeLedgerBlock(raw)
	if err != nil {
		return err
	}
	_, err = AuthenticatedPoolCertificates(full)
	return err
}

func measureOpening(tb testing.TB, raw []byte) ([]byte, *ledger.BabbageBlockHeader, int) {
	tb.Helper()
	wire, err := EncodeBlockOpening(raw)
	require.NoError(tb, err)
	env, err := DecodeOpeningEnvelope(wire)
	require.NoError(tb, err)
	block, err := env.DecodeBody()
	require.NoError(tb, err)
	return wire, env.Header(), len(block.PoolCertificates())
}

func TestSelectiveBlockOpening(t *testing.T) {
	for _, fixture := range openingFixtures(t) {
		t.Run(fixture.Name, func(t *testing.T) {
			raw := fixture.Raw
			wire, h, certs := measureOpening(t, raw)
			compareOpening(t, raw, wire)
			t.Logf("height=%d full=%d opening=%d saved=%d pool_certificates=%d",
				h.BlockNumber(), len(raw), len(wire), len(raw)-len(wire), certs)
		})
	}
}

// Compare only the blocks through the anchor. The temporary descendants
// already support header-only witnesses.
func TestSelectiveBlockOpeningHistories(t *testing.T) {
	type block struct {
		Height struct {
			Number uint64 `json:"revision_height"`
		} `json:"height"`
		Raw []byte `json:"block_cbor"`
	}
	histories := []string{
		"native-recovery", "native-heartbeat-free", "native-idle",
		"native-boundary-control", "native-boundary-count", "native-boundary-size",
		"native-boundary-combined", "native-boundary-limit",
	}
	for _, name := range histories {
		t.Run(name, func(t *testing.T) {
			var history struct {
				Honest struct{ Blocks []block }
				Header struct {
					Bridge []block `json:"bridge_blocks"`
					Anchor block   `json:"anchor_block"`
				}
			}
			require.NoError(t, json.Unmarshal(readOpeningGzip(t, "testdata/"+name+".json"), &history))
			var blocks []block
			if len(history.Honest.Blocks) != 0 {
				// These histories begin at 967 and settle through 1125.
				for _, b := range history.Honest.Blocks {
					if b.Height.Number <= 1125 {
						blocks = append(blocks, b)
					}
				}
				require.Len(t, blocks, 159)
			} else {
				blocks = append(history.Header.Bridge, history.Header.Anchor)
			}
			var fullBytes, openingBytes int
			for _, b := range blocks {
				wire, err := EncodeBlockOpening(b.Raw)
				require.NoError(t, err)
				compareOpening(t, b.Raw, wire)
				fullBytes += len(b.Raw)
				openingBytes += len(wire)
			}
			t.Logf("blocks=%d full=%d opening=%d saved=%d", len(blocks), fullBytes, openingBytes, fullBytes-openingBytes)
		})
	}
}

// Compare receiver work. Witness construction and header cryptography are
// outside the timer, as are packet state changes and host transaction costs.
func BenchmarkSelectiveBlockOpening(b *testing.B) {
	for _, fixture := range openingFixtures(b) {
		raw := fixture.Raw
		wire, _, _ := measureOpening(b, raw)
		b.Run(fixture.Name+"/full", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if err := inspectFullBlock(raw, true); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(len(raw)), "input-B")
		})
		b.Run(fixture.Name+"/opening", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := DecodeBlockOpening(wire); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(len(wire)), "input-B")
		})
	}
}
