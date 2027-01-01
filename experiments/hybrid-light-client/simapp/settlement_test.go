package simapp

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/ledger"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/stretchr/testify/require"
)

// With 10,000 units of total stake each unit is one basis point. An idle
// pool holds the balance. Blocks 101-105 are in epoch 7 and 106 starts
// epoch 8. The five-pool and stake thresholds apply at the anchor.
func TestSettlementBoundaries(t *testing.T) {
	f := signedChain(t)
	a := newApp(t)
	code := a.store(t, "v2")
	var ids []string
	bindings := map[string]obj{}
	for _, p := range f.pools {
		id := string(ledger.IssuerVkey(p.cold.Public().(ed25519.PublicKey)).Hash().Bytes())
		ids = append(ids, id)
		bindings[id] = binding(hash(p.vrf), 0)
	}
	amounts := func(weights []uint64) map[string]uint64 {
		result := map[string]uint64{ids[11]: 10000}
		for i, n := range weights {
			if n > 0 {
				result[ids[i]] = n
			}
			result[ids[11]] -= n
		}
		return result
	}
	exact := []uint64{100, 100, 100, 100, 111}
	above := []uint64{101, 100, 100, 100, 111}
	below := []uint64{100, 100, 100, 100, 110}
	const insufficient = "insufficient qualified producers or stake"
	for _, tc := range []struct {
		name           string
		depth          int
		previous, next []uint64
		height         uint64
		rejection      string
	}{
		{"23 descendants", 23, exact, exact, 101, "insufficient or excessive settlement depth"},
		{"four distinct producers above stake threshold", 24, []uint64{150, 150, 150, 150}, []uint64{150, 150, 150, 150}, 101, insufficient},
		{"five producers at 510 bps", 24, below, below, 101, insufficient},
		{"five producers at 511 bps", 24, exact, exact, 101, ""},
		{"five producers above threshold", 25, above, above, 101, ""},
		{"loss of stake before settlement", 24, exact, below, 101, insufficient},
		{"next epoch cannot increase anchor credit", 24, below, exact, 101, insufficient},
		{"newly active sixth producer has no anchor stake", 24, []uint64{100, 100, 100, 100, 110, 0}, []uint64{100, 100, 100, 100, 110, 300}, 101, insufficient},
		// At height 106 the first producer has 500 bps but can count only
		// its previous share plus 50. The other four contribute 411 bps.
		{"credit capped at 510 bps", 24, []uint64{49, 100, 100, 100, 111}, []uint64{500, 100, 100, 100, 111}, 106, insufficient},
		{"credit capped at 511 bps", 24, []uint64{50, 100, 100, 100, 111}, []uint64{500, 100, 100, 100, 111}, 106, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := amounts(tc.previous)
			pools, root := registry(t, base, bindings)
			// A registered pool can be absent from the active stake table.
			for i, w := range tc.previous {
				if w == 0 {
					pools = append(pools, []any{[]byte(ids[i]), uint64(0), bindings[ids[i]]})
				}
			}
			init := initialState(t, f.initial)
			init["pools"] = pools
			certify(t, init, f.signers, f.signers.Anchor(7), root)
			id := a.create(t, code, 100, encode(t, init), make([]byte, 32))
			rows, nextRoot := table(t, amounts(tc.next))
			require.NoError(t, a.update(id, certMsg(t, f.certificate(t, nextRoot))))
			require.NoError(t, a.update(id, encode(t, obj{"stake": obj{"rows": rows}})))
			h := f.history(t, nil, len(tc.previous), 1)
			end := int(tc.height - 100)
			msg := encode(t, obj{"observe": obj{"blocks": h.blocks[:end], "headers": h.headers[end : end+tc.depth]}})
			if tc.rejection != "" {
				rejectUpdate(t, a, id, msg, tc.rejection)
				return
			}
			require.NoError(t, a.update(id, msg))
			require.Equal(t, ct.NewHeight(0, tc.height), a.client(t, id).LatestHeight)
			// The checkpoint advances only through the anchor, never its descendants.
			var state struct {
				Head      struct{ Epoch uint64 }
				NextReady bool `json:"next_ready"`
			}
			require.NoError(t, json.Unmarshal(a.client(t, id).Data, &state))
			if tc.height == 101 {
				require.Equal(t, uint64(7), state.Head.Epoch)
				require.True(t, state.NextReady)
			} else {
				require.Equal(t, uint64(8), state.Head.Epoch)
				require.False(t, state.NextReady)
			}
		})
	}
}

// Pin the dates independently of the contract's calendar arithmetic.
func TestRegistrationAgeCutoff(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	f := signedChain(t)
	h := f.history(t, nil, 5, 1)
	for _, tc := range []struct{ anchor, cutoff string }{
		{"2027-01-15", "2026-07-15"},
		{"2026-08-31", "2026-02-28"},
		{"2024-08-31", "2024-02-29"},
	} {
		t.Run(tc.anchor, func(t *testing.T) {
			anchor, err := time.Parse(time.DateOnly, tc.anchor)
			require.NoError(t, err)
			date, err := time.Parse(time.DateOnly, tc.cutoff)
			require.NoError(t, err)
			a.ctx = a.ctx.WithBlockTime(anchor.Add(29 * time.Second))
			start := anchor.Add(-time.Duration(offset+35) * time.Second)
			cutoff := uint64(date.Sub(start) / time.Second)
			for _, first := range []uint64{cutoff - 1, cutoff, cutoff + 1} {
				init := initialState(t, f.initial)
				init["rules"].(obj)["start_ns"] = start.UnixNano()
				for _, row := range init["pools"].([]any) {
					row.([]any)[2].(obj)["stable"].([]any)[1] = first
				}
				id := a.create(t, code, 100, encode(t, init), make([]byte, 32))
				f.install(t, a, id)
				if first < cutoff {
					require.NoError(t, a.update(id, h.observe(t, 0, 1)))
				} else {
					rejectUpdate(t, a, id, h.observe(t, 0, 1), "insufficient qualified")
				}
			}
		})
	}
}

// Six pools produce in sequence. One is too young to count. At the
// rollover only the first five have produced in the epoch just completed.
func TestProductionWindow(t *testing.T) {
	f := signedChain(t)
	a := newApp(t)
	code := a.store(t, "v2")
	h := f.history(t, nil, 6, 1)
	first := ledger.IssuerVkey(f.pools[0].cold.Public().(ed25519.PublicKey)).Hash().Bytes()
	for _, history := range []int{8, 16} {
		init := initialState(t, f.initial)
		for _, row := range init["pools"].([]any) {
			fields := row.([]any)
			stable := fields[2].(obj)["stable"].([]any)
			stable[3] = history
			if fields[0] == base64.StdEncoding.EncodeToString(first) {
				stable[1] = offset
			}
		}
		id := a.create(t, code, 100, encode(t, init), make([]byte, 32))
		f.install(t, a, id)
		require.NoError(t, a.update(id, h.observe(t, 0, 1)))
		// The sixth pool first appears as a descendant. It needs history
		// from one of the previous five epochs to count at height 106.
		if history == 16 {
			rejectUpdate(t, a, id, h.observe(t, 1, 6), "insufficient qualified")
		} else {
			require.NoError(t, a.update(id, h.observe(t, 1, 6)))
		}
	}
}
