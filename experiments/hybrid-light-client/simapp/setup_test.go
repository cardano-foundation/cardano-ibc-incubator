package simapp

import (
	"bytes"
	"sort"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/stretchr/testify/require"
)

type obj = map[string]any

func table(t *testing.T, amounts map[string]uint64) ([]obj, []byte) {
	entries := make([]mithril.StakeEntry, 0, len(amounts))
	keys := map[string][]byte{}
	for id, amount := range amounts {
		name := ledger.NewBlake2b224([]byte(id)).Bech32("pool")
		entries = append(entries, mithril.StakeEntry{PoolID: name, Stake: amount})
		keys[name] = []byte(id)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].PoolID < entries[j].PoolID })
	var rows []obj
	for _, e := range entries {
		rows = append(rows, obj{"pool": keys[e.PoolID], "amount": e.Stake})
	}
	root, err := mithril.StakeDistributionRoot(entries)
	require.NoError(t, err)
	return rows, unhex(t, root)
}

func anchorState(a mithril.Anchor) obj {
	return obj{"epoch": a.Epoch, "avk": a.AggregateVerificationKey, "parameters": a.ProtocolParametersHash}
}

func binding(vrf []byte, seq uint64) obj {
	return obj{"stable": []any{vrf, 0, seq, 1, false}}
}
func registry(t *testing.T, amounts map[string]uint64, bindings map[string]obj) ([][]any, []byte) {
	rows, root := table(t, amounts)
	var pools [][]any
	for _, row := range rows {
		id := row["pool"].([]byte)
		b := bindings[string(id)]
		if b == nil {
			b = obj{"transition": obj{"first": 0}}
		}
		pools = append(pools, []any{id, row["amount"], b})
	}
	return pools, root
}
func bootstrap(t *testing.T, c checkpoint, a mithril.Anchor) obj {
	amounts := map[string]uint64{string(c.Pool): c.Stake}
	if c.Total > c.Stake {
		amounts[string(make([]byte, 28))] = c.Total - c.Stake
	}
	pools, root := registry(t, amounts, map[string]obj{string(c.Pool): binding(c.VRF, c.Sequence)})
	return obj{
		"rules": obj{
			"chain": "local-cardano", "start_ns": (1800000000 - c.Slot - 30) * 1e9, "slot_ns": 1e9,
			"first_epoch": a.Epoch, "first_slot": c.Slot, "epoch_slots": 432000, "window": 100,
			"kes_slots": 129600, "max_kes": c.MaxKES, "active_num": 1, "active_den": c.ActiveDen,
			"trusting_ns": 48 * time.Hour, "drift_ns": 60 * time.Second,
			"host_policy": bytes.Repeat([]byte{1}, 28), "host_name": []byte("host"),
			"lane_policy": bytes.Repeat([]byte{2}, 28),
		},
		"point":  obj{"height": c.Height, "slot": c.Slot, "epoch": a.Epoch, "hash": c.Hash},
		"nonce":  obj{"epoch": c.Nonce, "candidate": c.Nonce, "evolving": c.Nonce, "last_block": []byte{}, "last_epoch": []byte{}},
		"anchor": anchorState(a), "pools": pools, "stake_root": root,
	}
}

func (c checkpoint) initial(t *testing.T) []byte {
	a, err := mithril.StakeAnchor(certificate(t, 660), 661)
	require.NoError(t, err)
	return encode(t, bootstrap(t, c, a))
}

func stage(t *testing.T, blocks ...[]byte) []byte {
	return encode(t, obj{"stage": obj{"blocks": blocks}})
}
func certMsg(t *testing.T, proof []byte) []byte {
	return encode(t, obj{"certificate": obj{"certificate": proof}})
}
