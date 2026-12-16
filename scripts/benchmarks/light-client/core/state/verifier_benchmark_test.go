package state

import (
	"bytes"
	"encoding/hex"
	"testing"
)

func BenchmarkAuthenticateBabbageWitness(b *testing.B) {
	fixture := loadBabbageWitnessFixture(b)
	poolKey := hex.EncodeToString(fixture.decodedHeader.IssuerVkey().Hash().Bytes())
	compactBlock := cloneTestProbabilisticBlock(fixture.block)
	compactBlock.BlockCbor = nil
	compactBlock.HeaderCbor = bytes.Clone(fixture.headerCbor)

	benchmarks := []struct {
		name  string
		block *ProbabilisticBlock
		size  int
	}{
		{name: "legacy_full_block", block: fixture.block, size: len(fixture.block.BlockCbor)},
		{name: "header_only", block: compactBlock, size: len(compactBlock.HeaderCbor)},
	}

	for _, benchmark := range benchmarks {
		b.Run(benchmark.name, func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(int64(benchmark.size))
			for b.Loop() {
				counters := map[string]uint64{poolKey: 8}
				authenticated, err := fixture.clientState.authenticateProbabilisticBlock(
					benchmark.block,
					"bridge",
					[]*EpochContext{fixture.epochContext},
					counters,
					false,
					testNonceTracker(b, benchmark.block, []*EpochContext{fixture.epochContext}), testPoolRegistryTracker(b, benchmark.block, []*EpochContext{fixture.epochContext}))
				if err != nil {
					b.Fatal(err)
				}
				if authenticated.operationalCertificateSequenceNumber != 8 || counters[poolKey] != 8 {
					b.Fatalf(
						"unexpected operational certificate result: sequence=%d counter=%d",
						authenticated.operationalCertificateSequenceNumber,
						counters[poolKey],
					)
				}
			}
		})
	}
}
