package crypto

import (
	"errors"
	"math"
	"math/big"
)

// One full certificate verification charges the following gas, before any
// separate message-cache lookup or host transaction charges:
//
//	CertificateBaseGas + CertificateByteGas * certificateBytes
//	+ PointDecodeGas * decodedPoints + AggregateSignerGas * aggregatedSigners
//	+ AggregateVerifyGas * aggregateChecks + MerkleHashGas * merkleHashes
//	+ IndexVisitGas * indexVisits + LotteryGas * lotteryChecks
//	+ TaylorWordSquareGas * sum(words * words over all Taylor steps)
//
// Each step counts the 64-bit words needed for its largest tracked numerator
// or denominator, rounded up with a minimum of one word.
const (
	CertificateBaseGas   uint64 = 200_000
	CertificateByteGas   uint64 = 1
	PointDecodeGas       uint64 = 25_000
	AggregateSignerGas   uint64 = 10_000
	AggregateVerifyGas   uint64 = 50_000
	MerkleHashGas        uint64 = 100
	IndexVisitGas        uint64 = 50
	LotteryGas           uint64 = 1_500
	TaylorWordSquareGas  uint64 = 32
	VerificationGasLimit uint64 = 36_000_000
)

var ErrVerificationBudget = errors.New("Mithril verification exceeds the operation gas budget")

// HostGasPanic preserves the host's panic across certificate parsing recovery.
// Only Meter wraps host callbacks. The verifier rethrows Cause unchanged.
type HostGasPanic struct{ Cause any }

// Meter belongs to one message execution. It must never be shared across
// transactions or stored on chain. A host callback enforces the transaction gas
// limit. Without one, VerificationGasLimit bounds standalone verification.
type Meter struct {
	consume func(uint64, string)
	spent   uint64
	limit   uint64
}

func NewMeter(consume func(uint64, string)) *Meter {
	if consume == nil {
		return NewLimitedMeter(VerificationGasLimit)
	}
	return &Meter{consume: consume}
}

// NewLimitedMeter bounds an offline verification pass.
func NewLimitedMeter(limit uint64) *Meter { return &Meter{limit: limit} }

func (m *Meter) Consumed() uint64 {
	if m == nil {
		return 0
	}
	return m.spent
}
func (m *Meter) Charge(amount uint64) {
	if m == nil {
		return
	}
	if amount > math.MaxUint64-m.spent {
		panic(ErrVerificationBudget)
	}
	m.spent += amount
	if m.consume != nil {
		func() {
			defer func() {
				if p := recover(); p != nil {
					panic(HostGasPanic{Cause: p})
				}
			}()
			m.consume(amount, "Mithril verification work")
		}()
	}
	if m.consume == nil && m.spent > m.limit {
		panic(ErrVerificationBudget)
	}
}
func (m *Meter) TaylorStep(values ...*big.Rat) {
	if m == nil {
		return
	}
	bits := 1
	for _, v := range values {
		if n := v.Num().BitLen(); n > bits {
			bits = n
		}
		if n := v.Denom().BitLen(); n > bits {
			bits = n
		}
	}
	words := uint64((bits + 63) / 64)
	if words > math.MaxUint64/words/TaylorWordSquareGas {
		panic(ErrVerificationBudget)
	}
	m.Charge(TaylorWordSquareGas * words * words)
}
