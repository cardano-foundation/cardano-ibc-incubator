package probabilisticcore

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/stretchr/testify/require"
)

type openingFixture struct {
	Name string
	Raw  []byte
}

func readOpeningGzip(tb testing.TB, name string) []byte {
	tb.Helper()
	compressed, err := os.ReadFile("testdata/" + name + ".gz")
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
		{"preview", readOpeningGzip(tb, "preview-block-4846910.cbor")},
		{"host-state-validity", readBlockFixture(tb, "testdata/babbage_host_state_tx_validity_block.hex")},
	}
	var pallas []openingFixture
	require.NoError(tb, json.Unmarshal(readOpeningGzip(tb, "pallas-blocks.json"), &pallas))
	require.Len(tb, pallas, 14)
	return append(fixtures, pallas...)
}

// Use the same body checks as appendObservationBlock through pool extraction.
// AuthenticatedPoolCertificates independently checks the body commitment again.
func inspectFullBlock(raw []byte) (ledger.Block, []PoolCertificate, error) {
	env, err := DecodeBlockEnvelope(raw)
	if err != nil {
		return nil, nil, err
	}
	if err := env.VerifyBodyCommitment(); err != nil {
		return nil, nil, err
	}
	full, err := DecodeLedgerBlock(raw)
	if err != nil {
		return nil, nil, err
	}
	certs, err := AuthenticatedPoolCertificates(full)
	return full, certs, err
}

// Exercise both decoders even when the full block is smaller. Use the
// existing pool verifier as the independent reference for the fallback.
func selectOpening(tb testing.TB, raw []byte) ([]byte, bool) {
	tb.Helper()
	full, certs, err := inspectFullBlock(raw)
	require.NoError(tb, err)
	env, err := DecodeBlockEnvelope(raw)
	require.NoError(tb, err)
	wire, err := cbor.Encode(makeBlockOpening(env))
	require.NoError(tb, err)
	body, err := decodeBlockOpening(wire)
	if len(certs) > 0 {
		require.ErrorIs(tb, err, errPoolWitnessesRequired)
		return raw, false
	}
	require.NoError(tb, err)
	checkOpeningProjection(tb, full, body)
	if len(raw) <= len(wire) {
		return raw, false
	}
	return wire, true
}

func TestSelectiveBlockOpening(t *testing.T) {
	for _, fixture := range openingFixtures(t) {
		t.Run(fixture.Name, func(t *testing.T) {
			raw := fixture.Raw
			chosen, opened := selectOpening(t, raw)
			env, err := DecodeBlockEnvelope(raw)
			require.NoError(t, err)
			body := env.body
			t.Logf("height=%d witnesses=%d auxiliary=%d full=%d chosen=%d saved=%d opened=%t",
				env.Header().BlockNumber(), len(body.transactionWitnessSets), len(body.transactionMetadataSet),
				len(raw), len(chosen), len(raw)-len(chosen), opened)
			switch fixture.Name {
			case "babbage10", "host-state-validity":
				require.False(t, opened)
			default:
				require.True(t, opened)
				// Each digest needs a two-byte CBOR prefix. Version 1 adds one byte.
				require.Equal(t, len(body.transactionWitnessSets)+len(body.transactionMetadataSet)-69, len(raw)-len(chosen))
			}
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
			require.NoError(t, json.Unmarshal(readOpeningGzip(t, name+".json"), &history))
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
			var fullBytes, chosenBytes, openings int
			for _, b := range blocks {
				chosen, opened := selectOpening(t, b.Raw)
				fullBytes += len(b.Raw)
				chosenBytes += len(chosen)
				if opened {
					openings++
				}
			}
			if len(history.Honest.Blocks) != 0 {
				require.Zero(t, openings)
			} else {
				// The boundary stress fixtures deliberately pad auxiliary data.
				require.Equal(t, len(blocks), openings)
			}
			t.Logf("blocks=%d opened=%d full=%d chosen=%d saved=%d", len(blocks), openings, fullBytes, chosenBytes, fullBytes-chosenBytes)
		})
	}
}

// Compare receiver work. Witness construction and header cryptography are
// outside the timer, as are packet state changes and host transaction costs.
func BenchmarkSelectiveBlockOpening(b *testing.B) {
	for _, fixture := range openingFixtures(b) {
		raw := fixture.Raw
		wire, opened := selectOpening(b, raw)
		if !opened {
			continue
		}
		b.Run(fixture.Name+"/full", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, _, err := inspectFullBlock(raw); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(len(raw)), "input-B")
		})
		b.Run(fixture.Name+"/opening", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := decodeBlockOpening(wire); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportMetric(float64(len(wire)), "input-B")
		})
	}
}
