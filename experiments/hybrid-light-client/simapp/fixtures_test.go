package simapp

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strings"
	"testing"

	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/golang/snappy"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

func read(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(name)
	require.NoError(t, err)
	return b
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	require.NoError(t, err)
	return b
}

func encode(t *testing.T, value any) []byte {
	t.Helper()
	b, err := json.Marshal(value)
	require.NoError(t, err)
	return b
}

const dataDir = "../../../cosmos/cardano-probabilistic-light-client-core/testdata/"

type checkpoint struct {
	Sequence  uint64
	Height    uint64 `json:"height"`
	Slot      uint64 `json:"slot"`
	Hash      []byte `json:"hash"`
	Pool      []byte `json:"pool"`
	VRF       []byte `json:"vrf"`
	Nonce     []byte `json:"nonce"`
	LastSlot  uint64 `json:"last_slot"`
	Major     uint64 `json:"major"`
	MaxKES    uint64 `json:"max_kes"`
	Stake     uint64 `json:"stake"`
	Total     uint64 `json:"total"`
	ActiveDen uint64 `json:"active_den"`
}

type blocks struct {
	start                                         checkpoint
	first, second, opening, firstHash, secondHash []byte
}

func loadBlocks(t *testing.T) blocks {
	var source struct {
		Praos struct {
			Pool, Vrf string
			Nonces    map[string]string
		}
		Boundary []struct{ Cbor, Hash, Parent string }
	}
	require.NoError(t, json.Unmarshal(read(t, "../../../tests/cardano-hard-fork/evidence/node-upgrade.json"), &source))
	first, second := source.Boundary[0], source.Boundary[1]
	c := checkpoint{Height: 3, Hash: unhex(t, first.Parent), Pool: unhex(t, source.Praos.Pool), VRF: unhex(t, source.Praos.Vrf), Nonce: unhex(t, source.Praos.Nonces["0"]),
		LastSlot: 1199, Major: 11, MaxKES: 60, Stake: 1, Total: 1, ActiveDen: 2}
	raw := unhex(t, second.Cbor)
	opening, err := core.EncodeBlockOpening(raw)
	require.NoError(t, err)
	return blocks{c, unhex(t, first.Cbor), raw, opening, unhex(t, first.Hash), unhex(t, second.Hash)}
}

type sample struct {
	name      string
	start     checkpoint
	raw, hash []byte
}

// Nonces and pool weights from the core's cardano_block_test.go. The parent
// and producer are pinned from each local capture before any trial.
func samples(t *testing.T) []sample {
	var samples []sample
	for _, f := range []struct {
		name, file, nonce string
		stake, total      uint64
	}{
		{"mainnet-7981223", "babbage_block.hex", "53606952e39eadd5eea559be517f9741c9538073e987ec1b7a6c7a05db6195d3", 4178103721131, 5019556879197493},
		{"preprod-5183974", "preprod-block-5183974.cbor", "e37b08f29f4facb85a31472c8a5b94ad733537dd44b7e48da6e70af18612f707", 294092558646913, 1568977530838797},
	} {
		raw := read(t, dataDir+f.file)
		if strings.HasSuffix(f.file, ".hex") {
			raw = unhex(t, strings.Join(strings.Fields(string(raw)), ""))
		}
		env, err := core.DecodeBlockEnvelope(raw)
		require.NoError(t, err)
		h := env.Header()
		vrf := blake2b.Sum256(h.Body.VrfKey)
		c := checkpoint{
			Sequence: uint64(h.Body.OpCert.SequenceNumber), Height: h.BlockNumber() - 1, Slot: h.SlotNumber() - 1, LastSlot: h.SlotNumber(), Major: h.Body.ProtoVersion.Major,
			Hash: h.Body.PrevHash.Bytes(), Pool: h.IssuerVkey().Hash().Bytes(), VRF: vrf[:], Nonce: unhex(t, f.nonce),
			MaxKES: 62, Stake: f.stake, Total: f.total, ActiveDen: 20,
		}
		samples = append(samples, sample{f.name, c, raw, h.Hash().Bytes()})
	}
	return samples
}

func (c checkpoint) native(ctx sdk.Context, raw []byte) error {
	ctx.GasMeter().ConsumeGas(state.NativeBlockVerificationGas+state.CBORScanBaseGas+state.CBORScanByteGas*uint64(len(raw)), "header and scan")
	var h *ledger.BabbageBlockHeader
	var verifyBody func() error
	if len(raw) > 0 && raw[0] == 0x86 {
		env, err := core.DecodeOpeningEnvelope(raw)
		if err != nil {
			return err
		}
		h = env.Header()
		verifyBody = func() error {
			ctx.GasMeter().ConsumeGas(state.CBORDecodeBaseGas+state.CBORDecodeByteGas*uint64(len(raw)), "decode opening")
			_, err := env.DecodeBody()
			return err
		}
	} else {
		env, err := core.DecodeBlockEnvelope(raw)
		if err != nil {
			return err
		}
		h = env.Header()
		verifyBody = env.VerifyBodyCommitment
	}
	vrf := blake2b.Sum256(h.Body.VrfKey)
	if h.BlockNumber() != c.Height+1 || h.SlotNumber() <= c.Slot || h.SlotNumber() > c.LastSlot || h.Body.ProtoVersion.Major != c.Major ||
		!bytes.Equal(h.Body.PrevHash[:], c.Hash) || !bytes.Equal(h.IssuerVkey().Hash().Bytes(), c.Pool) || !bytes.Equal(vrf[:], c.VRF) {
		return errors.New("unexpected block")
	}
	ok, _, err := core.VerifyNativeHeader(h, c.Nonce, 129600, c.MaxKES, core.PraosLeaderEligibilityParameters{
		StakeNumerator: c.Stake, StakeDenominator: c.Total, ActiveSlotNumerator: 1, ActiveSlotDenominator: c.ActiveDen,
	})
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("invalid Praos header")
	}
	return verifyBody()
}

func certificate(t *testing.T, epoch int) []byte {
	name := fmt.Sprintf(dataDir+"mithril/mainnet-epoch-%d-certificate.json.gz", epoch)
	r, err := gzip.NewReader(bytes.NewReader(read(t, name)))
	require.NoError(t, err)
	defer r.Close()
	b, err := io.ReadAll(r)
	require.NoError(t, err)
	return b
}

type stake struct {
	anchor, next                  mithril.Anchor
	initial, raw, projected, root []byte
}

func loadStake(t *testing.T, epoch int) stake {
	s := stake{raw: certificate(t, epoch)}
	projected, avk, params := project(t, s.raw)
	var err error
	var anchor mithril.Anchor
	switch epoch {
	case 661:
		anchor, err = mithril.StakeAnchor(certificate(t, 660), 661)
		require.NoError(t, err)
	case 671:
		// Isolated mainnet vector, pinned by testdata/mithril/metering-sources.json.
		// Its own AVK is an explicit checkpoint, not a chain from epoch 661.
		require.Equal(t, "ab15ede122c75e4ba65367294460deefef95067274c6a4befb5e2292cb60bc78", fmt.Sprintf("%x", sha256.Sum256(s.raw)))

		anchor = mithril.Anchor{Epoch: 671, AggregateVerificationKey: avk, ProtocolParametersHash: params}
	default:
		t.Fatal("no anchor for requested epoch")
	}
	s.anchor = anchor
	next, dist, err := mithril.VerifyCertificate(anchor, s.raw)
	require.NoError(t, err)
	require.Equal(t, uint64(epoch-1), dist.Epoch)
	s.next, s.root = next, unhex(t, dist.MerkleRoot)
	c := loadBlocks(t).start
	c.Height = anchor.Epoch
	s.initial = encode(t, bootstrap(t, c, anchor))
	s.projected = projected
	return s
}
func project(t *testing.T, raw []byte) ([]byte, string, string) {
	// Project only the signed message parts and STM witness. No trusted digest
	// crosses this boundary. The client gets the verification key from its store.
	var cert struct {
		AVK     string `json:"aggregate_verification_key"`
		Message struct {
			Parts map[string]any `json:"message_parts"`
		} `json:"protocol_message"`
		Metadata struct {
			Parameters struct {
				K, M uint64
				Phi  float64 `json:"phi_f"`
			} `json:"parameters"`
		} `json:"metadata"`
		Signature string `json:"multi_signature"`
	}
	require.NoError(t, json.Unmarshal(raw, &cert))
	parts, p := cert.Message.Parts, cert.Metadata.Parameters
	phi := uint32(math.RoundToEven(p.Phi * (1 << 24)))
	canonical, err := mithril.CanonicalPhiF(phi)
	require.NoError(t, err)
	require.Equal(t, p.Phi, canonical)
	parts["k"], parts["m"], parts["phi"] = p.K, p.M, phi
	projectSignature(t, parts, unhex(t, cert.Signature))

	params, err := mithril.ProtocolParametersHash(p.K, p.M, p.Phi)
	require.NoError(t, err)
	return encode(t, parts), cert.AVK, params
}

func (s stake) native(ctx sdk.Context) error {
	_, _, err := mithril.VerifyCertificateWithMeter(s.anchor, s.raw, crypto.NewMeter(ctx.GasMeter().ConsumeGas))
	return err
}

func deflate(t *testing.T, raw []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w, err := flate.NewWriter(&b, flate.BestCompression)
	require.NoError(t, err)
	_, err = w.Write(raw)
	require.NoError(t, err)
	require.NoError(t, w.Close())
	return b.Bytes()
}

func projectSignature(t *testing.T, parts obj, raw []byte) {
	t.Helper()
	require.LessOrEqual(t, len(raw), 96*1024)
	compressed := snappy.Encode(nil, raw)
	if len(compressed) > 47_250 {
		compressed = deflate(t, raw)
		require.LessOrEqual(t, len(compressed), 47_250)
		parts["compression"] = "deflate"
	}
	parts["multi_signature"] = compressed
}
