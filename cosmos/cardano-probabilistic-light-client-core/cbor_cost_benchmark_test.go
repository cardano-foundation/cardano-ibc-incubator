package probabilisticcore

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
)

type cborCostCase struct {
	name   string
	raw    []byte
	header bool
	source string
}

func cborCostCases(tb testing.TB) []cborCostCase {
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
	var cases []cborCostCase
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
		cases = append(cases, cborCostCase{"fixture_" + name, raw, false, name}, cborCostCase{"header_" + name, fields[0], true, name})
	}
	add := func(name string, raw []byte) {
		cases = append(cases, cborCostCase{name, raw, false, "synthetic, not a signed ledger-valid block"})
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
		cases = append(cases, cborCostCase{fmt.Sprintf("invalid_header_%d", size), array(size - 5), true, "synthetic"})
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

func cborCostDecode(path string, c cborCostCase) (ledger.Block, error) {
	switch path {
	case "header":
		_, err := DecodeLedgerHeader(c.raw)
		return nil, err
	case "primary":
		return decodePrimaryBlock(c.raw)
	case "fallback":
		return decodeRawBodyBlock(c.raw)
	case "raw_fields":
		_, _, err := rawBlockFields(c.raw)
		return nil, err
	default:
		return DecodeLedgerBlock(c.raw)
	}
}

// This benchmarks decoding only. Modified bodies do not have valid signatures.
// Primary and fallback are measured separately as well as through the shipped
// entry point. They are diagnostic costs and must not be added to that entry point.
func BenchmarkCardanoCBOR(b *testing.B) {
	for _, c := range cborCostCases(b) {
		paths := []string{"full", "primary", "fallback", "raw_fields"}
		if c.header {
			paths = []string{"header"}
		}
		for _, path := range paths {
			b.Run(c.name+"/"+path, func(b *testing.B) {
				_, wantErr := cborCostDecode(path, c)
				b.SetBytes(int64(len(c.raw)))
				b.ReportAllocs()
				b.ResetTimer()
				for b.Loop() {
					_, err := cborCostDecode(path, c)
					if (err != nil) != (wantErr != nil) {
						b.Fatal("nondeterministic decode outcome")
					}
				}
				b.ReportMetric(float64(len(c.raw)), "input-B")
			})
		}
	}
}

func TestCardanoCBORBenchmarkFixtures(t *testing.T) {
	var manifest []map[string]any
	for _, c := range cborCostCases(t) {
		path := "full"
		if c.header {
			path = "header"
		}
		block, err := cborCostDecode(path, c)
		row := map[string]any{"name": c.name, "bytes": len(c.raw), "sha256": fmt.Sprintf("%x", sha256.Sum256(c.raw)), "source": c.source, "header": c.header, "decoded": err == nil, "fallback": BlockDecodeFallbackCause(block) != nil}
		if err != nil {
			row["error"] = err.Error()
		}
		// Shipped fixtures must continue to decode. Synthetic acceptance says
		// nothing about signatures, body commitments or ledger validity.
		if strings.HasPrefix(c.name, "fixture_") || strings.HasPrefix(c.name, "header_") {
			if err != nil {
				t.Fatal(c.name, err)
			}
		}
		manifest = append(manifest, row)
		if dir := os.Getenv("CARDANO_CBOR_BENCH_INPUTS"); dir != "" {
			if err := os.WriteFile(filepath.Join(dir, c.name+".cbor"), c.raw, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if path := os.Getenv("CARDANO_CBOR_BENCH_MANIFEST"); path != "" {
		raw, err := json.MarshalIndent(manifest, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, append(raw, '\n'), 0644); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("%d deterministic cases", len(manifest))
}

// A fresh test process reads one prepared fixture. Fixture generation is kept
// outside this process so it does not warm the decoder before measurement.
func TestCardanoCBORFirstDecode(t *testing.T) {
	path := os.Getenv("CARDANO_CBOR_FIRST_INPUT")
	if path == "" {
		t.Skip("invoked by the benchmark runner")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	_, err = DecodeLedgerBlock(raw)
	elapsed := time.Since(start)
	runtime.ReadMemStats(&after)
	row := map[string]any{"case": strings.TrimSuffix(filepath.Base(path), ".cbor"), "bytes": len(raw), "elapsed_ns": elapsed.Nanoseconds(), "allocated_bytes": after.TotalAlloc - before.TotalAlloc, "allocations": after.Mallocs - before.Mallocs, "decoded": err == nil}
	encoded, _ := json.Marshal(row)
	fmt.Println("CBOR_FIRST_DECODE " + string(encoded))
}
