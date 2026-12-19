//go:build darwin || linux

package state

import (
	"bufio"
	"compress/gzip"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	"github.com/stretchr/testify/require"
)

func readBenchmarkChain(b *testing.B, file string) []string {
	b.Helper()
	f, err := os.Open("../../../scripts/benchmarks/light-client/testdata/" + file)
	require.NoError(b, err)
	defer f.Close()
	gz, err := gzip.NewReader(f)
	require.NoError(b, err)
	defer gz.Close()
	scan := bufio.NewScanner(gz)
	scan.Buffer(make([]byte, 65536), MaxMithrilCertificateBytes+1)
	var certificates []string
	for scan.Scan() {
		certificates = append(certificates, scan.Text())
	}
	require.NoError(b, scan.Err())
	require.NotEmpty(b, certificates)
	return certificates
}

func certificateBenchAnchor(b *testing.B, raw string) mithril.Anchor {
	b.Helper()
	var cert struct {
		Key      string `json:"aggregate_verification_key"`
		Protocol struct {
			Parts map[string]string `json:"message_parts"`
		} `json:"protocol_message"`
	}
	require.NoError(b, json.Unmarshal([]byte(raw), &cert))
	epoch, err := strconv.ParseUint(cert.Protocol.Parts["current_epoch"], 10, 64)
	require.NoError(b, err)
	params, err := mithril.ProtocolParametersHash(1944, 16948, 0.2)
	require.NoError(b, err)
	return mithril.Anchor{Epoch: epoch, AggregateVerificationKey: cert.Key, ProtocolParametersHash: params}
}

// Change only the field relevant to each failure. Keep every signature and
// registered key a valid compressed point so the pairing case reaches BLS.
func benchRejectedCertificate(b *testing.B, raw string, stage string) string {
	b.Helper()
	var cert map[string]json.RawMessage
	require.NoError(b, json.Unmarshal([]byte(raw), &cert))
	var encoded string
	require.NoError(b, json.Unmarshal(cert["multi_signature"], &encoded))
	proof, err := hex.DecodeString(encoded)
	require.NoError(b, err)
	proof = benchRejectedProof(b, proof, stage)
	cert["multi_signature"], err = json.Marshal(hex.EncodeToString(proof))
	require.NoError(b, err)
	result, err := json.Marshal(cert)
	require.NoError(b, err)
	return string(result)
}

func benchRejectedProof(b *testing.B, proof []byte, stage string) []byte {
	b.Helper()
	if stage == "truncated_proof" {
		// Keep the hex encoding valid so the verifier parses the entire proof.
		require.Equal(b, byte('}'), proof[len(proof)-1])
		return proof[:len(proof)-1]
	}
	var aggregate struct {
		Signatures [][2]json.RawMessage `json:"signatures"`
		Proof      struct {
			Values  [][]int  `json:"values"`
			Indices []uint64 `json:"indices"`
			Hasher  any      `json:"hasher"`
		} `json:"batch_proof"`
	}
	require.NoError(b, json.Unmarshal(proof, &aggregate))
	var err error
	if stage == "membership" {
		aggregate.Proof.Values[0][0] ^= 1
	} else {
		type signature struct {
			Sigma   []int           `json:"sigma"`
			Indices []uint64        `json:"indexes"`
			Signer  json.RawMessage `json:"signer_index"`
		}
		var first, last signature
		end := len(aggregate.Signatures) - 1
		require.NoError(b, json.Unmarshal(aggregate.Signatures[0][0], &first))
		require.NoError(b, json.Unmarshal(aggregate.Signatures[end][0], &last))
		switch stage {
		case "aggregate":
			last.Sigma = first.Sigma
		case "last_signer_type":
			// Quote the final index so every preceding signer still decodes.
			last.Signer, err = json.Marshal(string(last.Signer))
			require.NoError(b, err)
		case "final_lottery":
			// Use an unclaimed index for the final draw. The benchmark checks
			// that the rejection indeed came from lottery verification.
			used := map[uint64]bool{}
			for _, entry := range aggregate.Signatures {
				var s signature
				require.NoError(b, json.Unmarshal(entry[0], &s))
				for _, idx := range s.Indices {
					used[idx] = true
				}
			}
			var unused uint64
			for used[unused] {
				unused++
			}
			last.Indices[len(last.Indices)-1] = unused
		default:
			b.Fatal("unknown certificate failure", stage)
		}
		aggregate.Signatures[end][0], err = json.Marshal(last)
		require.NoError(b, err)
	}
	proof, err = json.Marshal(aggregate)
	require.NoError(b, err)
	return proof
}

// Padding is legal JSON whitespace. It holds the byte budget constant without
// implying that a full message is also the most computationally expensive one.
func fillCertificateBudget(b *testing.B, certs []string) []string {
	b.Helper()
	remain := MaxMithrilCertificateBytes
	for _, cert := range certs {
		remain -= len(cert)
	}
	require.GreaterOrEqual(b, remain, 0)
	padded := slices.Clone(certs)
	padded[len(padded)-1] += strings.Repeat(" ", remain)
	return padded
}

func certificateWorkload(b *testing.B, name string) (mithril.Anchor, []string, string) {
	b.Helper()
	if name == "single" {
		raw, err := os.ReadFile(os.Getenv("MITHRIL_BENCH_CERTIFICATE"))
		require.NoError(b, err)
		cert := string(raw)
		return certificateBenchAnchor(b, cert), []string{cert}, ""
	}
	if name == "larger" || name == "truncated_proof_at_limit" {
		chain := readBenchmarkChain(b, "benchmark-larger.jsonl.gz")
		require.Len(b, chain, 1)
		anchor := certificateBenchAnchor(b, chain[0])
		if name == "larger" {
			return anchor, chain, ""
		}
		chain[0] = benchRejectedCertificate(b, chain[0], "truncated_proof")
		return anchor, fillCertificateBudget(b, chain), "multi-signature: aggregate signature: unexpected EOF"
	}
	chain := readBenchmarkChain(b, "benchmark-chain.jsonl.gz")
	require.Len(b, chain, MaxMithrilCertificates)
	large := chain[len(chain)-1]
	single := []string{large}
	anchor := certificateBenchAnchor(b, large)
	switch name {
	case "large":
		return anchor, single, ""
	case "membership":
		return anchor, []string{benchRejectedCertificate(b, large, name)}, "invalid batch path"
	case "aggregate":
		return anchor, []string{benchRejectedCertificate(b, large, name)}, "invalid signature"
	case "final_lottery":
		return anchor, []string{benchRejectedCertificate(b, large, name)}, "lottery check failed"
	case "malformed_at_limit":
		padded := fillCertificateBudget(b, single)[0]
		return anchor, []string{padded[:len(padded)-1] + "!"}, "invalid character"
	case "wrong_type_at_limit":
		altered := strings.Replace(large, `"k":1944`, `"k":"1944"`, 1)
		require.NotEqual(b, large, altered)
		return anchor, fillCertificateBudget(b, []string{altered}), "cannot unmarshal string"
	case "last_signer_type_at_limit":
		altered := benchRejectedCertificate(b, large, "last_signer_type")
		return anchor, fillCertificateBudget(b, []string{altered}), "multi-signature: signature: json: cannot unmarshal string"
	case "batch_at_limit", "batch_final_lottery":
		var failure string
		if name == "batch_final_lottery" {
			chain[len(chain)-1] = benchRejectedCertificate(b, large, "final_lottery")
			failure = "certificate 7: invalid Mithril certificate: multi-signature: lottery check failed"
		}
		return certificateBenchAnchor(b, chain[0]), fillCertificateBudget(b, chain), failure
	}
	b.Fatalf("unknown workload %q", name)
	return mithril.Anchor{}, nil, ""
}

func BenchmarkMithrilCertificateWorkloads(b *testing.B) {
	names := []string{
		"large", "larger", "membership", "aggregate", "final_lottery",
		"malformed_at_limit", "wrong_type_at_limit", "truncated_proof_at_limit", "last_signer_type_at_limit",
		"batch_at_limit", "batch_final_lottery",
	}
	if os.Getenv("MITHRIL_BENCH_CERTIFICATE") != "" {
		names = []string{"single"}
	}
	for _, name := range names {
		b.Run(name, func(b *testing.B) {
			anchor, certs, failure := certificateWorkload(b, name)
			require.NoError(b, (&MithrilStakeCertificates{Certificates: certs}).ValidateBasic())
			var size int
			for _, cert := range certs {
				size += len(cert)
			}
			b.ReportAllocs()
			b.ResetTimer()
			var start, finish syscall.Rusage
			require.NoError(b, syscall.Getrusage(syscall.RUSAGE_SELF, &start))
			var gas uint64
			for i := 0; i < b.N; i++ {
				meter := crypto.NewLimitedMeter(math.MaxUint64)
				next, distributions, err := mithril.VerifyCertificatesWithMeter(anchor, certs, meter)
				if failure == "" {
					if err != nil || len(distributions) != len(certs) || next.Epoch != anchor.Epoch+uint64(len(certs)) {
						b.Fatalf("unexpected chain result: %v", err)
					}
				} else if !errors.Is(err, mithril.ErrInvalidCertificate) || !strings.Contains(err.Error(), failure) {
					b.Fatalf("unexpected rejection: %v", err)
				}
				if i > 0 && meter.Consumed() != gas {
					b.Fatal("gas varied between iterations")
				}
				gas = meter.Consumed()
			}
			b.StopTimer()
			require.NoError(b, syscall.Getrusage(syscall.RUSAGE_SELF, &finish))
			if name == "last_signer_type_at_limit" {
				// Each of the first 249 signers paid for both point decodes.
				require.Equal(b, crypto.CertificateBaseGas+uint64(size)*crypto.CertificateByteGas+249*2*crypto.PointDecodeGas, gas)
			}
			cpu := finish.Utime.Nano() - start.Utime.Nano() + finish.Stime.Nano() - start.Stime.Nano()
			b.ReportMetric(float64(cpu)/float64(b.N), "cpu-ns/op")
			peak := finish.Maxrss
			if runtime.GOOS == "linux" {
				peak *= 1024
			}
			b.ReportMetric(float64(peak), "process-peak-B")
			b.ReportMetric(float64(gas), "gas/op")
			b.ReportMetric(float64(size), "wire-B/op")
			if name == "single" {
				// Replay with the offline budget after measuring the full verification.
				limit, err := strconv.ParseUint(os.Getenv("MITHRIL_BENCH_OFFLINE_GAS"), 10, 64)
				require.NoError(b, err)
				_, _, err = mithril.VerifyCertificateWithMeter(anchor, []byte(certs[0]), crypto.NewLimitedMeter(limit))
				if gas > limit {
					require.ErrorIs(b, err, crypto.ErrVerificationBudget)
				} else {
					require.NoError(b, err)
				}
			}
		})
	}
}
