package simapp

import (
	"bytes"
	"os"
	"strconv"
	"testing"
	"time"

	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	ch "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"
)

// Address of the public test key in injective/probe/key_test.go.
const injectiveSigner = "inj14mhvr9emwpfarks8q824gv0nk7z5wltgklnr3r"

func TestExportReplay(t *testing.T) {
	dir := os.Getenv("INJECTIVE_FIXTURES")
	if dir == "" {
		t.Skip("only used by the Injective harness")
	}
	var c caribicHistory
	readGzip(t, "testdata/caribic.json.gz", &c)
	base := c.Points[0]
	at := func(p observedPoint) time.Time { return c.Genesis.SystemStart.Add(time.Duration(p.Slot) * time.Second) }
	var steps []obj
	for _, step := range c.steps(t, "opening") {
		p := step.point
		item := obj{"height": p.Height, "hash": p.Hash, "timestamp": at(p).UnixNano(), "time": step.Time, "observation": step.Observation}
		if e := step.certify; e != 0 {
			proof, _, _ := project(t, c.Certificates[e-priorCertificate])
			rows, _ := table(t, c.weights(t, e+1))
			item["cert"] = certMsg(t, proof)
			item["stake"] = encode(t, obj{"stake": obj{"rows": rows}})
		}
		steps = append(steps, item)
	}
	x := obj{"size": 5, "address": injectiveSigner, "time": at(base).Add(time.Second), "epoch": bootstrapEpoch,
		"initial": c.bootstrap(t), "height": base.Height, "root": make([]byte, 32), "steps": steps}
	require.NoError(t, os.WriteFile(dir+"/5.json", encode(t, x), 0600))
}

// The two SDK forks cannot be linked together. Use their common protobuf
// wire format to drive the Injective build with the v10 comparison histories.
func TestExportInjective(t *testing.T) {
	dir := os.Getenv("INJECTIVE_FIXTURES")
	if dir == "" {
		t.Skip("only used by the Injective harness")
	}
	for _, n := range []int{10, 12, 661, 671, 2500, 5376} {
		size := n
		if n == 10 {
			size = 12
		}
		var s *stake
		if n == 661 || n == 671 {
			v := loadStake(t, n)
			s = &v
			size = 12
		}
		f := sharedFixture(t, size, injectiveSigner, s)
		var traffic map[string][]byte
		if n == 10 {
			traffic = f.traffic(t)
		}
		pb := func(x interface{ Marshal() ([]byte, error) }) []byte {
			b, e := x.Marshal()
			require.NoError(t, e)
			return b
		}
		x := obj{
			"size": size, "address": injectiveSigner, "time": f.hostTime,
			"client": pb(f.client), "consensus": pb(f.consensus), "initial": f.initial,
			"bootstrap": f.bootstrapCert, "raw": f.rawCert, "cert": certMsg(t, f.cert),
		}
		if s != nil {
			x["epoch"] = s.next.Epoch
			x["avk"] = s.next.AggregateVerificationKey
			x["params"] = s.next.ProtocolParametersHash
			x["expected"] = s.root
		} else {
			x["next"] = pb(f.next)
			x["stake"] = f.stake
			x["root"] = f.root
			x["proof"] = f.proof
			x["absent"] = f.absent
			x["recv"] = pb(&f.recv)
			x["timeout"] = pb(&f.timeout)
			var bs, obs [][]byte
			for _, b := range f.blocks {
				bs = append(bs, pb(b))
			}
			x["blocks"] = bs
			x["headers"] = f.headers
			for _, r := range [][2]int{{0, 1}, {1, 2}, {2, 3}, {3, 7}, {7, 8}} {
				obs = append(obs, f.observe(t, r[0], r[1]))
			}
			x["obs"] = obs
			if n == 10 {
				x["traffic"] = traffic
			}
			if n == 5376 {
				heavy := f.chain
				heavy.bodies = make(map[int][]byte)
				for i := 0; i < 8; i++ {
					heavy.bodies[i] = fullBody(t, i)
				}
				full := heavy.history(t, nil, 12, 0)
				for i := 0; i < 8; i++ {
					opening, err := core.EncodeBlockOpening(full.blocks[i])
					require.NoError(t, err)
					full.blocks[i] = opening
				}
				x["full"] = [][]byte{full.observe(t, 0, 1), full.observe(t, 0, 4), full.observe(t, 0, 7), full.observe(t, 0, 8)}
				// Repeat the largest accepted request with only the last
				// descendant's KES signature changed.
				last := bytes.Clone(full.headers[30])
				last[len(last)-1] ^= 1
				x["invalid"] = encode(t, obj{"observe": obj{"blocks": full.blocks[:7], "headers": append(full.headers[7:30:30], last)}})
			}
			if n == 12 {
				ack := []byte("{\"result\":\"AQ==\"}")
				lane, proof := sparse(t, "acks/ports/transfer/channels/channel-0/sequences/2", ch.CommitAcknowledgement(ack))
				a := f.chain.history(t, bridgeTx(t, f.root, lane), 12, 0)
				var err error
				a.blocks[0], err = core.EncodeBlockOpening(a.blocks[0])
				require.NoError(t, err)
				x["ack"] = ack
				x["ackproof"] = proof
				x["ackupdate"] = a.observe(t, 0, 1)
				fork := f.chain
				fork.arbitraryEra = true
				switched := fork.history(t, bridgeTx(t, f.root, lane), 12, 0)
				x["fork"] = switched.observe(t, 0, 1)
				deep := f.chain
				deep.headerCount = 128
				long := deep.history(t, bridgeTx(t, f.root, lane), 12, 0)
				x["depth"] = encode(t, obj{"observe": obj{"blocks": long.blocks[:1], "headers": long.headers[1:]}})
				x["wide"] = long.observe(t, 0, 97)
			}
		}
		require.NoError(t, os.WriteFile(dir+"/"+strconv.Itoa(n)+".json", encode(t, x), 0600))
	}

	c, init, _, _ := mainnetBootstrap(t)
	v := loadStake(t, 661)
	x := obj{
		"size": 2671, "address": injectiveSigner, "time": time.Unix(1800000000, 0).UTC(),
		"initial": encode(t, init), "root": c.Hash, "height": c.Height,
		"cert": certMsg(t, v.projected), "epoch": v.next.Epoch,
		"avk": v.next.AggregateVerificationKey, "params": v.next.ProtocolParametersHash,
		"expected": v.root,
	}
	require.NoError(t, os.WriteFile(dir+"/2671.json", encode(t, x), 0600))
}

// Fill the configured 90,112 byte body budget with six synthetic
// transactions. The client checks the signed body and bridge effects.
// This does not model ledger admission or UTxO availability.
func fullBody(t *testing.T, index int) []byte {
	const limit = 90112
	var txs, witnesses []any
	address := append([]byte{0x60}, make([]byte, 28)...)
	for i := 0; i < 6; i++ {
		var outputs []any
		for j := 0; j < 388; j++ {
			outputs = append(outputs, []any{address, 2000000 + j})
		}
		input := hash([]byte{byte(index), byte(i)})
		txs = append(txs, map[uint64]any{0: []any{[]any{input, 0}}, 1: outputs, 2: 500000})
		witnesses = append(witnesses, obj{})
	}
	fields := []any{nil, txs, witnesses, map[uint64]any{}, []any{}}
	// Auxiliary data is committed even when omitted from the opening.
	remain := limit - (len(marshal(t, fields)) - 2)
	require.Greater(t, remain, 8)
	// Each metadata byte string is at most 64 bytes. Use single-byte
	// integers to reach the exact body limit without crossing an item boundary.
	var chunks []any
	for remain > 140 {
		chunks = append(chunks, make([]byte, 64))
		remain -= 66
	}
	fields[3] = map[uint64]any{0: map[uint64]any{0: chunks}}
	for len(marshal(t, fields)) < limit+2 {
		chunks = append(chunks, 0)
		fields[3] = map[uint64]any{0: map[uint64]any{0: chunks}}
	}
	block := marshal(t, fields)
	require.Equal(t, limit, len(block)-2)
	return block
}
