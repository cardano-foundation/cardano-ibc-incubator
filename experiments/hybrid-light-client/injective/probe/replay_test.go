package hybrid

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	ct "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
	"github.com/stretchr/testify/require"
)

type step struct {
	Height, Timestamp        uint64
	Time                     time.Time
	Hash                     string
	Observation, Cert, Stake []byte
}

func (h *host) storage() int {
	it := h.IBCKeeper.ClientKeeper.ClientStore(h.context(), h.id).Iterator(nil, nil)
	n := 0
	for ; it.Valid(); it.Next() {
		n += len(it.Key()) + len(it.Value())
	}
	require.NoError(h.t, it.Close())
	return n
}

// Optionally exercise the pinned relayer's real state decoder. We can
// also give its generic update encoder a known ID and prepared message.
func hermes(t *testing.T, input []byte, args ...string) []byte {
	cmd := exec.Command(os.Getenv("HYBRID_HERMES"), args...)
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	require.NoError(t, err)
	return out
}

func TestHermesDiscovery(t *testing.T) {
	if os.Getenv("HYBRID_HERMES") == "" {
		t.Skip("run with check-hermes.sh")
	}
	for _, hybrid := range []bool{false, true} {
		h := setup(t, 12, hybrid, false)
		raw := h.IBCKeeper.ClientKeeper.ClientStore(h.context(), h.id).Get([]byte("clientState"))
		result := strings.SplitN(string(hermes(t, raw, "discover")), "\n", 2)[0]
		t.Log(result)
		if hybrid {
			require.Contains(t, result, "/ibc.lightclients.wasm.v1.ClientState")
		} else {
			require.Contains(t, result, "/ibc.lightclients.probabilistic.v1.ClientState accepted")
		}
	}
}

func (h *host) relay(label string, data []byte) {
	m := h.message(data)
	if os.Getenv("HYBRID_HERMES") != "" {
		raw := hermes(h.t, data, "update", h.id, h.f.Address)
		require.Equal(h.t, h.AppCodec().MustMarshal(m), raw)
		m = &ct.MsgUpdateClient{}
		h.AppCodec().MustUnmarshal(raw, m)
	}
	h.send(label, m)
}

func TestReplay(t *testing.T) {
	h := setup(t, 5, true, false)
	ck := h.IBCKeeper.ClientKeeper
	heights := []uint64{h.f.Height}
	record := func(phase string, height uint64, retained int) int {
		size := h.storage()
		fmt.Printf("STORAGE %s\n", enc(t, map[string]any{"phase": phase, "height": height, "checkpoints": retained, "bytes": size}))
		return size
	}
	initial := record("bootstrap", h.f.Height, 1)
	crossings := 0
	require.Len(t, h.f.Steps, 78)
	for _, s := range h.f.Steps {
		if h.now.Before(s.Time) {
			h.now = s.Time
			h.block()
		}
		if len(s.Cert) > 0 {
			h.relay("cert", s.Cert)
			h.relay("stake", s.Stake)
			crossings++
		}
		h.relay("observation", s.Observation)
		height := ct.NewHeight(0, s.Height)
		require.Equal(t, height, h.client().GetLatestHeight())
		cs, ok := ck.GetClientConsensusState(h.context(), h.id, height)
		require.True(t, ok)
		var v struct {
			Point     struct{ Hash []byte }
			Timestamp uint64
		}
		require.NoError(t, json.Unmarshal(cs.(*wt.ConsensusState).Data, &v))
		require.Equal(t, s.Hash, hex.EncodeToString(v.Point.Hash))
		require.Equal(t, s.Timestamp, v.Timestamp)
		heights = append(heights, s.Height)
		record("settled", s.Height, len(heights))
	}
	require.Equal(t, 3, crossings)
	require.Equal(t, ct.NewHeight(0, 6808), h.client().GetLatestHeight())
	h.roundtrip(6808)
	peak := h.storage()
	pruned := 0
	for _, n := range heights[:len(heights)-1] {
		height := ct.NewHeight(0, n)
		ts, e := h.client().GetTimestampAtHeight(h.context(), ck.ClientStore(h.context(), h.id), h.AppCodec(), height)
		require.NoError(t, e)
		data := enc(t, map[string]any{"prune": map[string]uint64{"height": n}})
		if int64(ts)+int64(48*time.Hour) > h.now.UnixNano() {
			_, _, err := h.Simulate(h.sign(maxGas, h.message(data)))
			require.ErrorContains(t, err, "retained proof still live")
			continue
		}
		h.relay("prune", data)
		_, found := ck.GetClientConsensusState(h.context(), h.id, height)
		require.False(t, found)
		pruned++
	}
	require.Equal(t, 66, pruned)
	remaining := record("pruned", 6808, len(heights)-pruned)
	require.Less(t, remaining, peak)
	h.roundtrip(6808)
	fmt.Printf("REPLAY checkpoints=%d crossings=%d pruned=%d initial=%d peak=%d remaining=%d\n", len(heights)-1, crossings, pruned, initial, peak, remaining)
}
