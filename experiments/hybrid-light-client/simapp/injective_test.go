package simapp

import (
	"os"
	"strconv"
	"testing"
	"time"

	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	ch "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"
)

// The two SDK forks cannot be linked together. Use their common protobuf
// wire format to drive the Injective build with the v10 comparison histories.
func TestExportInjective(t *testing.T) {
	dir := os.Getenv("INJECTIVE_FIXTURES")
	if dir == "" {
		t.Skip("only used by the Injective harness")
	}
	// Address of the public test key in injective/probe/key_test.go.
	const who = "inj14mhvr9emwpfarks8q824gv0nk7z5wltgklnr3r"
	for _, n := range []int{12, 661, 671, 2500, 5376} {
		size := n
		var s *stake
		if n == 661 || n == 671 {
			v := loadStake(t, n)
			s = &v
			size = 12
		}
		f := sharedFixture(t, size, who, s)
		pb := func(x interface{ Marshal() ([]byte, error) }) []byte {
			b, e := x.Marshal()
			require.NoError(t, e)
			return b
		}
		x := obj{
			"size": size, "address": who, "time": f.hostTime,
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
			}
		}
		require.NoError(t, os.WriteFile(dir+"/"+strconv.Itoa(n)+".json", encode(t, x), 0600))
	}

	c, init, _, _ := mainnetBootstrap(t)
	v := loadStake(t, 661)
	x := obj{
		"size": 2671, "address": who, "time": time.Unix(1800000000, 0).UTC(),
		"initial": encode(t, init), "root": c.Hash, "height": c.Height,
		"cert": certMsg(t, v.projected), "epoch": v.next.Epoch,
		"avk": v.next.AggregateVerificationKey, "params": v.next.ProtocolParametersHash,
		"expected": v.root,
	}
	require.NoError(t, os.WriteFile(dir+"/2671.json", encode(t, x), 0600))
}
