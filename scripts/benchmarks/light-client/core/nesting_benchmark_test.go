package probabilisticcore

import (
	"strconv"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
)

func BenchmarkMetadataDecoderNesting(b *testing.B) {
	for _, depth := range []int{32, 1100, 4096, cbor.MaxNestedLevels - 2} {
		b.Run(strconv.Itoa(depth), func(b *testing.B) {
			raw := nestedMetadataSet(depth)
			b.SetBytes(int64(len(raw)))
			b.ReportAllocs()
			for b.Loop() {
				if _, err := decodeTransactionMetadataSet(raw); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkRawWitnessDecoderNesting(b *testing.B) {
	for _, depth := range []int{32, 88, 4096, cbor.MaxNestedLevels - 4} {
		b.Run(strconv.Itoa(depth), func(b *testing.B) {
			raw := nestedWitnessSet(depth, true)
			b.SetBytes(int64(len(raw)))
			b.ReportAllocs()
			for b.Loop() {
				if _, err := decodeConwayWitnessSets(raw, 1); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkDeepNativeReferenceScript(b *testing.B) {
	for _, era := range []string{"babbage", "conway"} {
		raw := blockWithDeepNativeScript(b, era)
		for _, path := range []string{"primary", "fallback", "combined"} {
			b.Run(era+"/"+path, func(b *testing.B) {
				decode := nativeScriptDecoder(era, path)
				b.ReportAllocs()
				for b.Loop() {
					if _, err := decode(raw); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}
