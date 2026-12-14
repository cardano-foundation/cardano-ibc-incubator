package probabilisticcore

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/blinklabs-io/gouroboros/cbor"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type cborCalibrationCase struct {
	name   string
	raw    []byte
	header bool
	source string
}

func cborCalibrationCases(tb testing.TB) []cborCalibrationCase {
	tb.Helper()
	encode := func(v any) []byte {
		raw, err := cbor.Encode(v)
		if err != nil {
			tb.Fatal(err)
		}
		return raw
	}
	load := func(name string) []byte {
		raw, err := os.ReadFile("testdata/" + name)
		if err != nil {
			tb.Fatal(err)
		}
		if strings.HasSuffix(name, ".gz") {
			r, e := gzip.NewReader(bytes.NewReader(raw))
			if e != nil {
				tb.Fatal(e)
			}
			defer r.Close()
			raw, err = io.ReadAll(r)
		} else {
			raw, err = hex.DecodeString(strings.Join(strings.Fields(string(raw)), ""))
		}
		if err != nil {
			tb.Fatal(err)
		}
		return raw
	}
	var cases []cborCalibrationCase
	var base []cbor.RawMessage
	for _, name := range []string{"babbage_block.hex", "conway_block.hex", "preview-block-4846910.cbor.gz", "babbage_host_state_tx_validity_block.hex"} {
		raw := load(name)
		var fields []cbor.RawMessage
		if _, err := cbor.Decode(raw, &fields); err != nil {
			tb.Fatal(err)
		}
		if name == "conway_block.hex" {
			base = fields
		}
		cases = append(cases, cborCalibrationCase{"fixture_" + name, raw, false, name}, cborCalibrationCase{"header_" + name, fields[0], true, name})
	}
	add := func(name string, raw []byte) {
		cases = append(cases, cborCalibrationCase{name, raw, false, "synthetic, not a signed ledger-valid block"})
	}
	metadataBlock := func(value []byte, target int) []byte {
		fields := append([]cbor.RawMessage(nil), base...)
		padding := 0
		for tries := 0; tries < 6; tries++ {
			// Auxiliary data: transaction 0, labels 0 (test value) and 1 (padding).
			meta := append([]byte{0xa1, 0, 0xa2, 0}, value...)
			meta = append(meta, 1)
			meta = append(meta, encode(make([]byte, padding))...)
			fields[3] = meta
			raw := encode(fields)
			if target == 0 || len(raw) == target {
				return raw
			}
			padding += target - len(raw)
			if padding < 0 {
				tb.Fatalf("metadata exceeds target %d", target)
			}
		}
		tb.Fatal("could not construct exact-size block")
		return nil
	}
	array := func(count int) []byte {
		raw := binary.BigEndian.AppendUint32([]byte{0x9a}, uint32(count))
		return append(raw, bytes.Repeat([]byte{0}, count)...)
	}
	for _, depth := range []int{0, 32, 1024, 4096, 8192, 16376} {
		value := append(bytes.Repeat([]byte{0x81}, depth), 0)
		add(fmt.Sprintf("metadata_depth_%d", depth), metadataBlock(value, 0))
		add(fmt.Sprintf("same_bytes_depth_%d", depth), metadataBlock(value, 96*1024))
	}
	for _, count := range []int{1024, 16384, 80000} {
		add(fmt.Sprintf("metadata_array_%d", count), metadataBlock(array(count), 0))
	}
	for _, count := range []int{1024, 10000} {
		raw := binary.BigEndian.AppendUint32([]byte{0xba}, uint32(count))
		for i := 0; i < count; i++ {
			raw = append(raw, encode(uint64(i))...)
			raw = append(raw, 0)
		}
		add(fmt.Sprintf("metadata_map_%d", count), metadataBlock(raw, 0))
		duplicate := binary.BigEndian.AppendUint32([]byte{0xba}, uint32(count))
		duplicate = append(duplicate, bytes.Repeat([]byte{0, 0}, count)...)
		add(fmt.Sprintf("duplicate_map_%d", count), metadataBlock(duplicate, 0))
	}
	for _, size := range []int{1024, 16384, 96 * 1024} {
		add(fmt.Sprintf("invalid_top_array_%d", size), array(size-5))
	}

	for _, field := range []struct {
		name  string
		index int
	}{{"transactions", 1}, {"witnesses", 2}, {"invalid", 4}} {
		for _, value := range []byte{0x00, 0xf6, 0xa0} {
			fields := append([]cbor.RawMessage(nil), base...)
			raw := binary.BigEndian.AppendUint32([]byte{0x9a}, 80000)
			fields[field.index] = append(raw, bytes.Repeat([]byte{value}, 80000)...)
			add(fmt.Sprintf("dense_%s_%02x", field.name, value), encode(fields))
		}
	}

	for _, count := range []int{1000, 10000} {
		fields := append([]cbor.RawMessage(nil), base...)
		fields[1] = append(binary.BigEndian.AppendUint32([]byte{0x9a}, uint32(count)), bytes.Repeat([]byte{0xa3, 0, 0x80, 1, 0x80, 2, 0}, count)...)
		fields[2] = append(binary.BigEndian.AppendUint32([]byte{0x9a}, uint32(count)), bytes.Repeat([]byte{0xa0}, count)...)
		add(fmt.Sprintf("minimal_transactions_%d", count), encode(fields))
	}
	add("declared_huge_array", []byte{0x9a, 0, 0x98, 0x96, 0x80})
	add("excess_depth", append(bytes.Repeat([]byte{0x81}, cbor.MaxNestedLevels+1), 0))
	dense := metadataBlock(array(80000), 0)
	for _, name := range []string{"metadata_early_break", "metadata_late_truncation", "metadata_late_type_error", "metadata_trailing_byte"} {
		raw := bytes.Clone(dense)
		switch name {
		case "metadata_early_break":
			raw[0] = 0xff
		case "metadata_late_truncation":
			raw = raw[:len(raw)-1]
		case "metadata_late_type_error":
			var fields []cbor.RawMessage
			if _, err := cbor.Decode(raw, &fields); err != nil {
				tb.Fatal(err)
			}
			fields[4] = []byte{0xa0}
			raw = encode(fields)
		case "metadata_trailing_byte":
			raw = append(raw, 0)
		}
		add(name, raw)
	}
	for _, size := range []int{32, 1100} {
		cases = append(cases, cborCalibrationCase{fmt.Sprintf("invalid_header_%d", size), array(size - 5), true, "synthetic"})
	}
	for _, c := range cases {
		limit := 96 * 1024
		if c.header {
			limit = 1100
		}
		if len(c.raw) > limit {
			tb.Fatalf("%s exceeds witness limit: %d", c.name, len(c.raw))
		}
	}
	return cases
}

// Recommit synthetic decoder inputs so the opening reaches typed decoding.
// This only updates the test header's body hash. No header signature is used.
func calibrationOpening(tb testing.TB, envelope *BlockEnvelope) []byte {
	tb.Helper()
	w := makeBlockOpening(envelope)
	digest := bodyCommitment(w.Transactions, w.WitnessHash[2:], w.AuxiliaryHash[2:], w.InvalidTransactions)
	w.Header = bytes.Replace(w.Header, envelope.Header().Body.BlockBodyHash.Bytes(), digest[:], 1)
	raw, err := cbor.Encode(w)
	if err != nil {
		tb.Fatal(err)
	}
	if len(raw) > MaxBlockCBORBytes {
		return nil
	}
	return raw
}

func inspectCalibrationOpening(raw []byte) error {
	env, err := DecodeOpeningEnvelope(raw)
	if err != nil {
		return err
	}
	_, err = env.DecodeBody()
	return err
}

// Synthetic bodies isolate decoder costs. They are not signed ledger-valid blocks.
func BenchmarkCBORCalibration(b *testing.B) {
	for _, c := range cborCalibrationCases(b) {
		if c.header {
			b.Run(c.name+"/header", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					_, _ = DecodeLedgerHeader(c.raw)
				}
				b.ReportMetric(float64(len(c.raw)), "input-B")
			})
			continue
		}
		b.Run(c.name+"/envelope", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				_, _ = DecodeBlockEnvelope(c.raw)
			}
			b.ReportMetric(float64(len(c.raw)), "input-B")
		})
		b.Run(c.name+"/full", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				_, _ = DecodeLedgerBlock(c.raw)
			}
			b.ReportMetric(float64(len(c.raw)), "input-B")
		})
		if envelope, err := DecodeBlockEnvelope(c.raw); err == nil {
			if wire := calibrationOpening(b, envelope); wire != nil {
				b.Run(c.name+"/opening", func(b *testing.B) {
					b.ReportAllocs()
					for b.Loop() {
						_ = inspectCalibrationOpening(wire)
					}
					b.ReportMetric(float64(len(wire)), "input-B")
				})
			}
			b.Run(c.name+"/commitment", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					_ = envelope.VerifyBodyCommitment()
				}
				b.ReportMetric(float64(len(c.raw)), "input-B")
			})
		}
	}
}

func TestExportCBORCalibrationInputs(t *testing.T) {
	dir := os.Getenv("CBOR_CALIBRATION_EXPORT")
	if dir == "" {
		t.Skip("benchmark input export")
	}
	for _, c := range cborCalibrationCases(t) {
		if c.header {
			continue
		}
		if env, err := DecodeBlockEnvelope(c.raw); err == nil {
			if wire := calibrationOpening(t, env); wire != nil {
				if err := os.WriteFile(filepath.Join(dir, c.name+".opening"), wire, 0600); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := os.WriteFile(filepath.Join(dir, c.name+".cbor"), c.raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCBORCalibrationFirstUse(t *testing.T) {
	path := os.Getenv("CBOR_CALIBRATION_INPUT")
	if path == "" {
		t.Skip("fresh-process calibration")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	switch os.Getenv("CBOR_CALIBRATION_PATH") {
	case "opening":
		err = inspectCalibrationOpening(raw)
	case "envelope":
		var envelope *BlockEnvelope
		envelope, err = DecodeBlockEnvelope(raw)
		if err == nil {
			err = envelope.VerifyBodyCommitment()
		}
	default:
		_, err = DecodeLedgerBlock(raw)
	}
	elapsed := time.Since(start).Nanoseconds()
	runtime.ReadMemStats(&after)
	row := map[string]any{"case": filepath.Base(path), "path": os.Getenv("CBOR_CALIBRATION_PATH"), "bytes": len(raw), "nanoseconds": elapsed, "allocated_bytes": after.TotalAlloc - before.TotalAlloc, "accepted": err == nil}
	if err != nil {
		row["error"] = err.Error()
	}
	encoded, _ := json.Marshal(row)
	fmt.Println("CBOR_CALIBRATION " + string(encoded))
}
