package mithril

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"hash"
	"io"
	"sync"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
)

const VerificationLookupGas uint64 = 5_000

// VerificationCache holds one successful result in memory. The host must give
// every message execution a fresh cache, including simulation and rechecks.
// It is never serialized. Changed inputs invalidate the result but retain the
// same operation budget. Callers receive copies so they cannot alter the memo.
type VerificationCache struct {
	mu            sync.Mutex
	meter         *crypto.Meter
	ready         bool
	key           [32]byte
	next          Anchor
	distributions []StakeDistribution
}

func NewVerificationCache(consume func(uint64, string)) *VerificationCache {
	return &VerificationCache{meter: crypto.NewMeter(consume)}
}
func (c *VerificationCache) Verify(anchor Anchor, certificates []string) (next Anchor, distributions []StakeDistribution, err error) {
	if c.meter == nil {
		return Anchor{}, nil, fmt.Errorf("uninitialized Mithril verification cache")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	defer func() {
		if p := recover(); p != nil {
			if host, ok := p.(crypto.HostGasPanic); ok {
				panic(host.Cause)
			}
			if p == crypto.ErrVerificationBudget {
				next, distributions, err = Anchor{}, nil, crypto.ErrVerificationBudget
				return
			}
			panic(p)
		}
	}()
	c.meter.Charge(VerificationLookupGas)
	h := sha256.New()
	var word [8]byte
	binary.BigEndian.PutUint64(word[:], anchor.Epoch)
	h.Write(word[:])
	write := func(s string) {
		c.meter.Charge(uint64(len(s)) * crypto.CertificateByteGas)
		writeCacheString(h, s)
	}
	write(anchor.AggregateVerificationKey)
	write(anchor.ProtocolParametersHash)
	binary.BigEndian.PutUint64(word[:], uint64(len(certificates)))
	h.Write(word[:])
	for _, certificate := range certificates {
		write(certificate)
	}
	var key [32]byte
	copy(key[:], h.Sum(nil))
	if c.ready && key == c.key {
		return c.next, append([]StakeDistribution(nil), c.distributions...), nil
	}
	c.ready = false
	next, distributions, err = VerifyCertificatesWithMeter(anchor, certificates, c.meter)
	if err != nil {
		return Anchor{}, nil, err
	}
	c.next, c.distributions, c.key, c.ready = next, append([]StakeDistribution(nil), distributions...), key, true
	return next, distributions, nil
}
func writeCacheString(h hash.Hash, s string) {
	var length [8]byte
	binary.BigEndian.PutUint64(length[:], uint64(len(s)))
	h.Write(length[:])
	io.WriteString(h, s)
}
