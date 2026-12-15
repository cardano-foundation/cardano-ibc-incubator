package crypto

import (
	"compress/gzip"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"math/big"
	"os"
	"slices"
	"sort"
	"testing"

	"github.com/stretchr/testify/require"
)

// Vectors from tests/mithril-reference, which signs with mithril-stm 0.12.0
// as pinned by the Mithril mainnet aggregator 0.9.22 (3f6cb73).
type referenceCase struct {
	Name   string `json:"name"`
	Params struct {
		K    uint64  `json:"k"`
		M    uint64  `json:"m"`
		PhiF float64 `json:"phi_f"`
	} `json:"params"`
	Message                  string `json:"message"`
	AggregateVerificationKey string `json:"aggregate_verification_key"`
	TotalStake               Stake  `json:"total_stake"`
	Parties                  []struct {
		Stake     Stake `json:"stake"`
		Signature *struct {
			Sigma   []uint8 `json:"sigma"`
			Indexes []Index `json:"indexes"`
		} `json:"signature"`
	} `json:"parties"`
	Aggregate *struct {
		MultiSignature string `json:"multi_signature"`
		Verified       bool   `json:"verified"`
	} `json:"aggregate"`
}

func loadReferenceCases(t *testing.T) []referenceCase {
	t.Helper()
	file, err := os.Open("../../testdata/mithril/stm-reference-vectors.json.gz")
	require.NoError(t, err)
	defer file.Close()
	reader, err := gzip.NewReader(file)
	require.NoError(t, err)
	var vectors struct {
		Lotteries []referenceCase `json:"lotteries"`
	}
	require.NoError(t, json.NewDecoder(reader).Decode(&vectors))
	require.NotEmpty(t, vectors.Lotteries)
	return vectors.Lotteries
}

func decodeHexJSON(t *testing.T, encoded string, value any) {
	t.Helper()
	raw, err := hex.DecodeString(encoded)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(raw, value))
}

// Every index upstream's signer won, and no other, wins here: the lottery
// value, its byte order and the lottery predicate all match upstream.
func TestLotteryMatchesUpstream(t *testing.T) {
	for _, reference := range loadReferenceCases(t) {
		t.Run(reference.Name, func(t *testing.T) {
			var avk StmAggrVerificationKey
			decodeHexJSON(t, reference.AggregateVerificationKey, &avk)
			require.Equal(t, reference.TotalStake, avk.TotalStake)
			message, err := hex.DecodeString(reference.Message)
			require.NoError(t, err)
			msgp := avk.MTCommitment.ConcatWithMsg(message)
			signed := 0
			for _, party := range reference.Parties {
				if party.Signature == nil {
					continue
				}
				signed++
				sigma, err := new(Signature).FromBytes(party.Signature.Sigma)
				require.NoError(t, err)
				var won []Index
				for index := Index(0); uint64(index) < reference.Params.M; index++ {
					ev, err := sigma.Eval(msgp, index)
					require.NoError(t, err)
					if EvLtPhi(reference.Params.PhiF, ev, party.Stake, avk.TotalStake) {
						won = append(won, index)
					}
				}
				expected := append([]Index(nil), party.Signature.Indexes...)
				sort.Slice(expected, func(i, j int) bool { return expected[i] < expected[j] })
				require.Equal(t, expected, won, "stake %d", party.Stake)
			}
			require.NotZero(t, signed)
		})
	}
}

// Upstream's aggregates verify, and claiming an index that did not win is
// rejected even when every signature and Merkle path is genuine.
func TestUpstreamAggregatesVerifyAndLostIndicesAreRejected(t *testing.T) {
	// Host gas observed with the original blst verifier, for the Rust-signed
	// aggregate and the same aggregate with an extra losing index.
	gas := map[string]struct{ signed, changed uint64 }{
		"mainnet parameters":         {942000, 945648},
		"phi_f 0.65":                 {2121556, 2125748},
		"phi_f 1":                    {140300, 0}, // Every index wins.
		"stakes above 2^53":          {326212, 186536},
		"stakes above 2^63 in total": {283012, 180902},
		"small quorum":               {94508, 98156},
	}

	for _, reference := range loadReferenceCases(t) {
		t.Run(reference.Name, func(t *testing.T) {
			require.NotNil(t, reference.Aggregate)
			require.True(t, reference.Aggregate.Verified)
			var avk StmAggrVerificationKey
			decodeHexJSON(t, reference.AggregateVerificationKey, &avk)
			message, err := hex.DecodeString(reference.Message)
			require.NoError(t, err)
			params := &StmParameters{K: reference.Params.K, M: reference.Params.M, PhiF: reference.Params.PhiF}
			var aggregate StmAggrSig
			decodeHexJSON(t, reference.Aggregate.MultiSignature, &aggregate)
			meter := NewMeter(nil)
			require.NoError(t, aggregate.VerifyWithMeter(message, &avk, params, meter))
			require.Equal(t, gas[reference.Name].signed, meter.Consumed())
			if reference.Params.PhiF == 1 {
				return
			}

			used := map[Index]bool{}
			for _, party := range aggregate.Signatures {
				for _, index := range party.Sig.Indexes {
					used[index] = true
				}
			}
			forged := aggregate
			forged.Signatures = append([]StmSigRegParty(nil), aggregate.Signatures...)
			party := forged.Signatures[0]
			signature := *party.Sig
			msgp := avk.MTCommitment.ConcatWithMsg(message)
			for index := Index(0); uint64(index) < params.M; index++ {
				ev, err := signature.Sigma.Eval(msgp, index)
				require.NoError(t, err)
				if !used[index] && !EvLtPhi(params.PhiF, ev, party.RegParty.Stake, avk.TotalStake) {
					signature.Indexes = append(append([]Index(nil), signature.Indexes...), index)
					break
				}
			}
			require.Greater(t, len(signature.Indexes), len(party.Sig.Indexes))
			forged.Signatures[0] = StmSigRegParty{Sig: &signature, RegParty: party.RegParty}
			meter = NewMeter(nil)
			require.ErrorContains(t, forged.VerifyWithMeter(message, &avk, params, meter), "lottery check failed")
			require.Equal(t, gas[reference.Name].changed, meter.Consumed())
		})
	}
}

func TestLotteryIndexUpperBound(t *testing.T) {
	reference := loadReferenceCases(t)[0]
	var aggregate StmAggrSig
	decodeHexJSON(t, reference.Aggregate.MultiSignature, &aggregate)
	var avk StmAggrVerificationKey
	decodeHexJSON(t, reference.AggregateVerificationKey, &avk)
	message, err := hex.DecodeString(reference.Message)
	require.NoError(t, err)
	msgp := avk.MTCommitment.ConcatWithMsg(message)

	party := aggregate.Signatures[0]
	index := party.Sig.Indexes[0] // A known winning index from the upstream fixture.
	party.Sig.Indexes = []Index{index}
	params := &StmParameters{K: 1, M: uint64(index) + 1, PhiF: reference.Params.PhiF}
	meter := NewMeter(nil)
	require.NoError(t, party.Sig.CheckIndicesWithMeter(params, party.RegParty.Stake, msgp, avk.TotalStake, meter))

	params.M = uint64(index)
	before := meter.Consumed()
	require.ErrorContains(t, party.Sig.CheckIndicesWithMeter(params, party.RegParty.Stake, msgp, avk.TotalStake, meter), "index out of bound")
	require.Equal(t, IndexVisitGas, meter.Consumed()-before)
	// The preliminary bounds check must reject the index before it counts toward quorum.
	params.K = 2
	require.ErrorContains(t, new(CoreVerifier).PreliminaryVerifyWithMeter(avk.TotalStake, []StmSigRegParty{party}, params, msgp, meter), "index out of bound")
}

func TestCommitmentMessageEncodingMatchesUpstream(t *testing.T) {
	for _, reference := range loadReferenceCases(t) {
		t.Run(reference.Name, func(t *testing.T) {
			var key StmAggrVerificationKey
			decodeHexJSON(t, reference.AggregateVerificationKey, &key)
			var aggregate StmAggrSig
			decodeHexJSON(t, reference.Aggregate.MultiSignature, &aggregate)
			message, err := hex.DecodeString(reference.Message)
			require.NoError(t, err)
			signatures, keys, err := aggregate.PreliminaryVerify(message, &key, &StmParameters{K: reference.Params.K, M: reference.Params.M, PhiF: reference.Params.PhiF})
			require.NoError(t, err)
			// Check the upstream BLS signature directly so lottery or Merkle
			// rejection cannot hide a different message encoding.
			signed := append(append([]byte(nil), message...), key.MTCommitment.Root...)
			require.NoError(t, new(Signature).VerifyAggregate(signed, keys, signatures))
			withCount := binary.BigEndian.AppendUint64(append([]byte(nil), message...), key.MTCommitment.NrLeaves)
			withCount = append(withCount, key.MTCommitment.Root...)
			require.Error(t, new(Signature).VerifyAggregate(withCount, keys, signatures))
		})
	}
}

// A repeated index is rejected before any lottery evaluation, so repeating a
// winning index can't multiply the verification cost. A losing index claimed
// twice fails as repeated, not at the lottery.
func TestRepeatedIndicesAreRejectedBeforeTheLottery(t *testing.T) {
	reference := loadReferenceCases(t)[0]
	var avk StmAggrVerificationKey
	decodeHexJSON(t, reference.AggregateVerificationKey, &avk)
	message, err := hex.DecodeString(reference.Message)
	require.NoError(t, err)
	params := &StmParameters{K: reference.Params.K, M: reference.Params.M, PhiF: reference.Params.PhiF}
	require.Less(t, params.PhiF, 1.0)
	var aggregate StmAggrSig
	decodeHexJSON(t, reference.Aggregate.MultiSignature, &aggregate)
	party := aggregate.Signatures[0]
	msgp := avk.MTCommitment.ConcatWithMsg(message)
	claimed := map[Index]bool{}
	for _, signature := range aggregate.Signatures {
		for _, index := range signature.Sig.Indexes {
			claimed[index] = true
		}
	}
	lost := Index(0)
	for ; uint64(lost) < params.M; lost++ {
		ev, err := party.Sig.Sigma.Eval(msgp, lost)
		require.NoError(t, err)
		if !claimed[lost] && !EvLtPhi(params.PhiF, ev, party.RegParty.Stake, avk.TotalStake) {
			break
		}
	}
	require.Less(t, uint64(lost), params.M)

	claim := func(indexes ...Index) StmAggrSig {
		forged := aggregate
		forged.Signatures = append([]StmSigRegParty(nil), aggregate.Signatures...)
		signature := *party.Sig
		signature.Indexes = append(append([]Index(nil), party.Sig.Indexes...), indexes...)
		forged.Signatures[0] = StmSigRegParty{Sig: &signature, RegParty: party.RegParty}
		return forged
	}
	forged := claim(lost, lost)
	require.ErrorContains(t, forged.Verify(message, &avk, params), "indices are not unique")
	won := party.Sig.Indexes[0]
	repeated := make([]Index, 250_000)
	for i := range repeated {
		repeated[i] = won
	}
	forged = claim(repeated...)
	require.ErrorContains(t, forged.Verify(message, &avk, params), "indices are not unique")
	forged = claim(lost, Index(params.M+1))
	require.ErrorContains(t, forged.Verify(message, &avk, params), "index out of bound")
}

// exactThreshold returns floor(2^512 * (1 - exp(w*c))), the lottery boundary
// for the binary64 c the verifier uses, computed to 1024 bits.
func exactThreshold(phiF float64, stake, total Stake) *big.Int {
	const precision = 1024
	c := new(big.Float).SetPrec(precision).SetFloat64(correctlyRoundedLog(1 - phiF))
	x := new(big.Float).SetPrec(precision).Quo(new(big.Float).SetPrec(precision).SetUint64(uint64(stake)), new(big.Float).SetPrec(precision).SetUint64(uint64(total)))
	x.Mul(x, c)
	exp := new(big.Float).SetPrec(precision).SetInt64(1)
	term := new(big.Float).SetPrec(precision).SetInt64(1)
	for n := int64(1); n < 400; n++ {
		term.Mul(term, x)
		term.Quo(term, new(big.Float).SetPrec(precision).SetInt64(n))
		exp.Add(exp, term)
	}
	p := new(big.Float).SetPrec(precision).Sub(new(big.Float).SetPrec(precision).SetInt64(1), exp)
	p.SetMantExp(p, 512)
	threshold, _ := p.Int(nil)
	return threshold
}

func littleEndianEV(value *big.Int) []byte {
	big := value.FillBytes(make([]byte, 64))
	ev := make([]byte, 64)
	for i, b := range big {
		ev[63-i] = b
	}
	return ev
}

func TestLotteryBoundaries(t *testing.T) {
	maxEV := littleEndianEV(new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 512), big.NewInt(1)))
	zero := make([]byte, 64)

	// mithril-stm treats phi_f within f64::EPSILON of 1 as always winning.
	require.True(t, EvLtPhi(1, maxEV, 1, 1_000_000))
	require.True(t, EvLtPhi(math.Nextafter(1, 0), maxEV, 1, 1_000_000))
	require.False(t, EvLtPhi(1-2*machineEpsilon, maxEV, 1, 1_000_000))

	// Invalid inputs lose instead of panicking.
	for _, phiF := range []float64{0, -0.1, 1.5, math.NaN(), math.Inf(1)} {
		require.False(t, EvLtPhi(phiF, zero, 1, 2), "phi_f %v", phiF)
	}
	require.False(t, EvLtPhi(0.2, zero, 1, 0), "zero total stake")
	require.False(t, EvLtPhi(0.2, zero[:63], 1, 2), "short lottery value")

	// The comparison resolves exactly either side of the boundary, including
	// for stakes that do not fit int64.
	for _, test := range []struct {
		phiF         float64
		stake, total Stake
	}{
		{0.2, 1, 3},
		{0.2, 2_431_347_067_481, 4_041_757_324_338_452},
		{0.65, 1, 11_111},
		{0.95, 2, 6},
		{0.2, 1 << 62, (1 << 63) + (1 << 62) + 6},
		{0.2, math.MaxUint64, math.MaxUint64},
	} {
		threshold := exactThreshold(test.phiF, test.stake, test.total)
		margin := new(big.Int).Lsh(big.NewInt(1), 400)
		require.True(t, EvLtPhi(test.phiF, littleEndianEV(new(big.Int).Sub(threshold, margin)), test.stake, test.total), "%+v below", test)
		require.False(t, EvLtPhi(test.phiF, littleEndianEV(new(big.Int).Add(threshold, margin)), test.stake, test.total), "%+v above", test)
	}
}

// The correctly rounded logarithm agrees with the platform logarithm to the
// last bit for the lottery's inputs, and is exact for the configured phi_f.
func TestCorrectlyRoundedLog(t *testing.T) {
	for _, phiF := range []float64{0.2, 0.65, 0.95, 0.5, 0.1} {
		require.Equal(t, math.Log(1-phiF), correctlyRoundedLog(1-phiF), "phi_f %v", phiF)
	}
	for x := 0.0001; x < 1; x += 0.0009765625 {
		got, want := correctlyRoundedLog(x), math.Log(x)
		require.LessOrEqual(t, math.Abs(got-want), math.Abs(math.Nextafter(want, 0)-want), "x %v", x)
	}
}

func TestBLSSignerWeightsMatchUpstream(t *testing.T) {
	cases := loadReferenceCases(t)
	i := slices.IndexFunc(cases, func(c referenceCase) bool { return c.Name == "stakes above 2^53" })
	require.NotEqual(t, -1, i, "missing two-signer reference case")
	var aggregate StmAggrSig
	decodeHexJSON(t, cases[i].Aggregate.MultiSignature, &aggregate)
	require.Len(t, aggregate.Signatures, 2)
	sigs, keys, err := new(CoreVerifier).CollectSigsVks(aggregate.Signatures)
	require.NoError(t, err)
	key, sig, err := new(Signature).Aggregate(keys, sigs)
	require.NoError(t, err)

	// mithril-stm 0.12.0 BlsSignature::aggregate returned these bytes for this signer order.
	require.Equal(t, "99dfeb3cb953ff51a7a9393e0b4744e2c8a39372b9821a0d1e6e78e284fc72a05ba5cc62a73e35ffa93df58e56d8c03901bb9b7742714f9dde99e3cc5d49465d16822eb1a54ce7586857027c43c103f7d3cb5e473818adf0f48530af5e69e3bb", hex.EncodeToString(key.ToBytes()))
	require.Equal(t, "841e2c60eda99a90a98a82aff94bb207dea050fab0cf8b343e6ac84420c699d2a699e6f817e7da340ed7baf4c893749e", hex.EncodeToString(sig.ToBytes()))
}
