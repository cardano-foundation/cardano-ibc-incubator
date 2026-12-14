package probabilisticcore

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/stretchr/testify/require"
)

// Opt-in replay of the same three mainnet days as the benchmark in #1288.
// Feed original block bytes through Gateway and verify its output in Go.
func TestMainnetGatewayOpenings(t *testing.T) {
	dir := os.Getenv("CARDANO_MAINNET_CHUNKS")
	if dir == "" {
		t.Skip("set CARDANO_MAINNET_CHUNKS to the directory containing the immutable files")
	}
	var total, opened, pool, fullBytes, chosenBytes int
	for _, sample := range []struct {
		first  int
		digest string
	}{
		{8048, "9025f4367c56e0bbb399482d88716430384192499d02b516c65ee5e511384a62"},
		{8548, "68e528f0ee7dc2105fc38e28a518e102f96f5c6b2d421f68a383a09547f8a2a8"},
		{9048, "95a98833cf3d575eccb82d8687705127d3275b980bfa11a3225228e0df5859ba"},
	} {
		hash := sha256.New()
		var prev string
		var height, slot uint64
		for chunk := sample.first; chunk < sample.first+4; chunk++ {
			data, err := os.ReadFile(filepath.Join(dir, fmt.Sprintf("%05d.chunk", chunk)))
			require.NoError(t, err)
			hash.Write(data)
			var blocks [][]byte
			for len(data) > 0 {
				var record struct {
					cbor.StructAsArray
					Era   uint
					Block cbor.RawMessage
				}
				data, err = rawBlockDecMode.UnmarshalFirst(data, &record)
				require.NoError(t, err)
				require.Equal(t, uint(7), record.Era)
				blocks = append(blocks, record.Block)
			}
			input, err := json.Marshal(blocks)
			require.NoError(t, err)
			cmd := exec.Command("node", "-r", "ts-node/register/transpile-only", "../../tests/injective-probabilistic-lifecycle/select-openings.cjs")
			cmd.Dir = "../../cardano/gateway"
			cmd.Stdin = bytes.NewReader(input)
			cmd.Stderr = os.Stderr
			output, err := cmd.Output()
			require.NoError(t, err)
			var selected [][]byte
			require.NoError(t, json.Unmarshal(output, &selected))
			require.Len(t, selected, len(blocks))
			for i, raw := range blocks {
				env, err := DecodeBlockEnvelope(raw)
				require.NoError(t, err)
				require.NoError(t, env.VerifyBodyCommitment())
				h := env.Header()
				if prev != "" {
					require.Equal(t, prev, HeaderPrevHash(h))
					require.Equal(t, height+1, h.BlockNumber())
					require.Greater(t, h.SlotNumber(), slot)
				}
				prev, height, slot = h.Hash().String(), h.BlockNumber(), h.SlotNumber()
				full, err := DecodeLedgerBlock(raw)
				require.NoError(t, err)
				certs, err := AuthenticatedPoolCertificates(full)
				require.NoError(t, err)
				total++
				fullBytes += len(raw)
				wire := selected[i]
				if len(certs) > 0 {
					pool++
				}
				shouldOpen := len(certs) == 0 && len(env.body.transactionWitnessSets)+len(env.body.transactionMetadataSet) > 69
				require.Equal(t, shouldOpen, len(wire) > 0, "height %d", height)
				if len(wire) > 0 {
					compareOpening(t, raw, wire)
					opened++
					chosenBytes += len(wire)
				} else {
					chosenBytes += len(raw)
				}
			}
			t.Logf("chunk %05d ends at height %d", chunk, height)
		}
		require.Equal(t, sample.digest, fmt.Sprintf("%x", hash.Sum(nil)))
	}
	t.Logf("blocks=%d opened=%d pool=%d bytes=%d->%d", total, opened, pool, fullBytes, chosenBytes)
}
