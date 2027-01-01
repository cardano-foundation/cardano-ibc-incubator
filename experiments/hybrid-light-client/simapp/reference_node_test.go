package simapp

import (
	"bytes"
	"compress/gzip"
	"encoding/hex"
	"encoding/json"
	"testing"

	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/mithriltest"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/fxamacker/cbor/v2"
	"github.com/shamaton/msgpack/v2"
	"github.com/stretchr/testify/require"
)

type nodeState struct {
	LastSlot                                                                 uint64
	EpochNonce, CandidateNonce, EvolvingNonce, LabNonce, LastEpochBlockNonce string
	OCertCounters                                                            map[string]uint64
}

type nodeBlock struct {
	Height, Slot uint64
	Hash         string
	Raw          string     `json:"block_cbor"`
	Header       string     `json:"header_cbor"`
	State        *nodeState `json:"node_state"`
}

type nodeHistory struct {
	Length      uint64 `json:"epoch_length"`
	Window      uint64 `json:"randomness_stabilisation_window_slots"`
	Slots       uint64 `json:"slots_per_kes_period"`
	MaxKES      uint64 `json:"max_kes_evolutions"`
	Numerator   uint64 `json:"active_slot_numerator"`
	Denominator uint64 `json:"active_slot_denominator"`
	Blocks      []nodeBlock
}

func readGzip(t *testing.T, name string, target any) {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(read(t, name)))
	require.NoError(t, err)
	defer r.Close()
	require.NoError(t, json.NewDecoder(r).Decode(target))
}

type storedNonce struct {
	Epoch     []byte `msgpack:"epoch"`
	Candidate []byte `msgpack:"candidate"`
	Evolving  []byte `msgpack:"evolving"`
	LastBlock []byte `msgpack:"last_block"`
	LastEpoch []byte `msgpack:"last_epoch"`
}

func (s nodeState) nonce(t *testing.T) storedNonce {
	return storedNonce{unhex(t, s.EpochNonce), unhex(t, s.CandidateNonce), unhex(t, s.EvolvingNonce), unhex(t, s.LabNonce), unhex(t, s.LastEpochBlockNonce)}
}

type storedSnapshot struct {
	Point struct {
		Height uint64 `msgpack:"height"`
		Slot   uint64 `msgpack:"slot"`
		Epoch  uint64 `msgpack:"epoch"`
		Hash   []byte `msgpack:"hash"`
	} `msgpack:"point"`
	Nonce storedNonce `msgpack:"nonce"`
}

// Observe the actual checkpoint written by the compiled contract. Do not use
// the Go light client to derive the expected nonce or certificate counter.
func checkStagedBlock(t *testing.T, a *app, id string, b nodeBlock, epoch uint64, pool string) {
	t.Helper()
	var pending struct {
		Snapshot storedSnapshot `msgpack:"snapshot"`
	}
	store := a.clients.ClientStore(a.ctx, id)
	require.Equal(t, []byte{1}, store.Get([]byte("pending")))
	require.NoError(t, msgpack.Unmarshal(store.Get([]byte("pending/0")), &pending))
	point := pending.Snapshot.Point
	require.Equal(t, b.Height, point.Height)
	require.Equal(t, b.Slot, point.Slot)
	require.Equal(t, epoch, point.Epoch)
	require.Equal(t, unhex(t, b.Hash), point.Hash)
	if b.State == nil {
		return
	}
	require.Equal(t, b.State.nonce(t), pending.Snapshot.Nonce, "slot %d", b.Slot)
	var seq uint64
	require.NoError(t, cbor.NewDecoder(bytes.NewReader(store.Get([]byte("pending/rows/0")))).Decode(&seq))
	require.Equal(t, map[string]uint64{pool: seq}, b.State.OCertCounters)
}

// This devnet capture has a single producer. A fresh certified checkpoint
// starts each window because settlement requires five qualifying producers.
func TestReferenceNodeReplay(t *testing.T) {
	var h nodeHistory
	readGzip(t, dataDir+"praos_nonce_node.json.gz", &h)
	require.Len(t, h.Blocks, 91)
	first := h.Blocks[0]
	require.Len(t, first.State.OCertCounters, 1)
	var pool string
	for pool = range first.State.OCertCounters {
		break
	}
	// The checkpoint's VRF binding comes from the captured header.
	var header, body []cbor.RawMessage
	require.NoError(t, cbor.Unmarshal(unhex(t, first.Header), &header))
	require.NoError(t, cbor.Unmarshal(header[0], &body))
	var vrf []byte
	require.NoError(t, cbor.Unmarshal(body[4], &vrf))
	signers, err := mithriltest.NewNetwork(100, 200, 300)
	require.NoError(t, err)
	a := newApp(t)
	code := a.store(t, "v2")
	for _, mode := range []string{"raw", "opening"} {
		t.Run(mode, func(t *testing.T) {
			var id string
			var base nodeBlock
			var observed, boundaries int
			for i, b := range h.Blocks[1:] {
				prev := h.Blocks[i]
				if i == 0 || (prev.Slot/h.Length > base.Slot/h.Length && prev.State != nil) {
					base = prev
					id = h.startWindow(t, a, code, base, pool, vrf, signers)
				}
				block := unhex(t, b.Raw)
				if mode == "opening" {
					compact, err := core.EncodeBlockOpening(block)
					require.NoError(t, err)
					block = compact
				}
				message := stage(t, block)
				if prev.Height != base.Height {
					message = encode(t, obj{"extend": obj{"candidate": unhex(t, prev.Hash), "blocks": [][]byte{block}}})
				}
				require.NoError(t, a.update(id, message), "slot %d", b.Slot)
				require.Equal(t, 1, a.stats.Queries)
				checkStagedBlock(t, a, id, b, b.Slot/h.Length, pool)
				if b.State != nil {
					observed++
				}
				if b.Slot/h.Length != prev.Slot/h.Length {
					boundaries++
				}
				if i == 0 {
					var headers [][]byte
					for _, desc := range h.Blocks[2:26] {
						headers = append(headers, unhex(t, desc.Header))
					}
					rejectUpdate(t, a, id, encode(t, obj{"settle": obj{"candidate": unhex(t, b.Hash), "headers": headers}}), "insufficient qualified")
				}
				require.Equal(t, ct.NewHeight(0, base.Height), a.client(t, id).LatestHeight)
			}
			require.Equal(t, 81, observed)
			require.Equal(t, 3, boundaries)
		})
	}
}

func (h nodeHistory) startWindow(t *testing.T, a *app, code []byte, base nodeBlock, pool string, vrf []byte, signers *mithriltest.Network) string {
	t.Helper()
	operator := unhex(t, pool)
	epoch := base.Slot / h.Length
	nonce := base.State.nonce(t)
	c := checkpoint{Height: base.Height, Slot: base.Slot, Hash: unhex(t, base.Hash), Nonce: nonce.Epoch, ActiveDen: h.Denominator, MaxKES: h.MaxKES}
	amounts := map[string]uint64{string(operator): 1}
	pools, root := registry(t, amounts, map[string]obj{string(operator): binding(hash(vrf), base.State.OCertCounters[pool])})
	init := checkpointState(c, epoch, pools)
	rules := init["rules"].(obj)
	rules["start_ns"] = (1800000000 - h.Blocks[len(h.Blocks)-1].Slot - 1) * 1e9
	rules["first_slot"], rules["epoch_slots"], rules["window"] = epoch*h.Length, h.Length, h.Window
	rules["active_num"], rules["kes_slots"] = h.Numerator, h.Slots
	init["nonce"] = obj{"epoch": nonce.Epoch, "candidate": nonce.Candidate, "evolving": nonce.Evolving, "last_block": nonce.LastBlock, "last_epoch": nonce.LastEpoch}
	certify(t, init, signers, signers.Anchor(epoch), root)
	id := a.create(t, code, base.Height, encode(t, init), make([]byte, 32))
	raw, err := signers.StakeCertificate(epoch, signers, hex.EncodeToString(root))
	require.NoError(t, err)
	cert, _, _ := project(t, []byte(raw))
	require.NoError(t, a.update(id, certMsg(t, cert)))
	rows, _ := table(t, amounts)
	require.NoError(t, a.update(id, encode(t, obj{"stake": obj{"rows": rows}})))
	return id
}
