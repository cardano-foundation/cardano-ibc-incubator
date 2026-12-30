package simapp

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"testing"

	ch "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"
)

// Build both packet lanes from the same 20 facts. Each proof must
// reconstruct the same root as the other proofs in that lane.
func (f *comparison) traffic(t *testing.T) map[string][]byte {
	var roots [2][]byte
	proofs := map[string][]byte{}
	for lane := range roots {
		values := map[string][]byte{}
		for i := 1; i <= 10; i++ {
			if i%2 != lane {
				continue
			}
			p := f.recv
			p.Sequence = uint64(i)
			suffix := fmt.Sprintf("/ports/transfer/channels/channel-0/sequences/%d", i)
			values["commitments"+suffix] = ch.CommitPacket(p)
			values["acks"+suffix] = ch.CommitAcknowledgement([]byte(`{"result":"AQ=="}`))
		}
		var tree [65]map[uint64][32]byte
		tree[0] = map[uint64][32]byte{}
		for key, value := range values {
			k, v := sha256.Sum256([]byte(key)), sha256.Sum256(value)
			pos := binary.BigEndian.Uint64(k[:8])
			require.NotContains(t, tree[0], pos)
			tree[0][pos] = sha256.Sum256(append(append([]byte{0}, k[:]...), v[:]...))
		}
		for d := 1; d <= 64; d++ {
			prev := tree[d-1]
			tree[d] = map[uint64][32]byte{}
			for i := range prev {
				left, right := prev[i&^1], prev[i|1]
				tree[d][i>>1] = sha256.Sum256(append(append([]byte{1}, left[:]...), right[:]...))
			}
		}
		lookup := func(d int, pos uint64) []byte { node := tree[d][pos]; return node[:] }
		roots[lane] = lookup(64, 0)
		for key, value := range values {
			root, proof := sparsePath(t, key, value, lookup)
			require.Equal(t, roots[lane], root)
			proofs[key] = proof
		}
	}
	f.setHistory(t, bridgeLanes(t, f.root, roots))
	return proofs
}
