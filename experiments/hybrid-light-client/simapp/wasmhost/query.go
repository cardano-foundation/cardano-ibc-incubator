// Package wasmhost provides the same metered cryptography for both test applications.
package wasmhost

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"

	"github.com/blinklabs-io/gouroboros/kes"
	"github.com/blinklabs-io/gouroboros/vrf"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/golang/snappy"
	"golang.org/x/crypto/blake2b"
)

type request struct {
	Praos *struct {
		Issuer, Hot, Body, Kes, Key, Proof, Output, Nonce []byte
		OpMessage                                         []byte `json:"op_message"`
		OpSignature                                       []byte `json:"op_signature"`
		Period, Slot                                      uint64
	}
	Stm *struct {
		Avk, Message string
		Signature    []byte
		K, M         uint64
		Phi          uint32
	}
}

func Query(ctx sdk.Context, raw json.RawMessage) ([]byte, error) {
	if len(raw) > 65_536 {
		return nil, errors.New("oversize query")
	}
	ctx.GasMeter().ConsumeGas(crypto.CertificateByteGas*uint64(len(raw)), "query bytes")
	var req request
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil || (req.Praos == nil) == (req.Stm == nil) {
		return nil, errors.New("unknown crypto request")
	}
	if p := req.Praos; p != nil {
		ctx.GasMeter().ConsumeGas(state.NativeBlockVerificationGas, "Praos")
		if len(p.Issuer) != 32 || len(p.Hot) != 32 || len(p.Body) > core.MaxHeaderCBORBytes ||
			len(p.OpMessage) != 48 || len(p.Nonce) != 32 || p.Slot > math.MaxInt64 || p.Period >= 64 ||
			!ed25519.Verify(p.Issuer, p.OpMessage, p.OpSignature) || !kes.VerifySignedKES(p.Hot, p.Period, p.Body, p.Kes) {
			return []byte("false"), nil
		}
		seed, err := vrf.MkInputVrf(int64(p.Slot), p.Nonce)
		if err != nil {
			return nil, err
		}
		output, err := vrf.VerifyAndHash(p.Key, p.Proof, seed)
		if err != nil || !bytes.Equal(output, p.Output) {
			return []byte("false"), nil
		}
		return []byte("true"), nil
	}
	ctx.GasMeter().ConsumeGas(crypto.CertificateBaseGas, "STM")
	return json.Marshal(verifySTM(req, crypto.NewMeter(ctx.GasMeter().ConsumeGas)))
}

// Use the core's wire decoder and metered verifier. Preserve SDK out-of-gas
// panics across the same input recovery boundary as VerifyCertificateWithMeter.
func verifySTM(req request, meter *crypto.Meter) (valid bool) {
	defer func() {
		if r := recover(); r != nil {
			if host, ok := r.(crypto.HostGasPanic); ok {
				panic(host.Cause)
			}
			valid = false
		}
	}()
	s := req.Stm
	phi, err := mithril.CanonicalPhiF(s.Phi)
	if err != nil || s.K == 0 || s.M == 0 || len(s.Message) != 64 {
		return false
	}
	raw, err := hex.DecodeString(s.Avk)
	var key crypto.StmAggrVerificationKey
	if err != nil || json.Unmarshal(raw, &key) != nil || key.MTCommitment == nil || key.TotalStake == 0 {
		return false
	}
	key.MTCommitment.Hasher, _ = blake2b.New256(nil)
	// The VM bounds the encoded query. Independently bound and charge the
	// expanded signature before allocating space for it.
	size, err := snappy.DecodedLen(s.Signature)
	if err != nil || size > 96*1024 {
		return false
	}
	meter.Charge(uint64(size) * crypto.CertificateByteGas)
	raw, err = snappy.Decode(nil, s.Signature)
	var sig crypto.StmAggrSig
	if err != nil || sig.UnmarshalJSONWithMeter(raw, meter) != nil || sig.BatchProof == nil || len(sig.Signatures) == 0 {
		return false
	}
	sig.BatchProof.Hasher, _ = blake2b.New256(nil)
	return sig.VerifyWithMeter([]byte(s.Message), &key, &crypto.StmParameters{K: s.K, M: s.M, PhiF: phi}, meter) == nil
}
