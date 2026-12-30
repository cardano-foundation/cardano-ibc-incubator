package hybrid

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"

	abci "github.com/cometbft/cometbft/abci/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/types"
	"github.com/stretchr/testify/require"
)

type archive struct {
	Snapshot *abci.Snapshot
	AppHash  []byte
	Chunks   [][]byte
}

func (h *host) saveSnapshot() {
	t := h.t
	height := uint64(h.LastBlockHeight())
	_, err := h.SnapshotManager().Create(height)
	require.NoError(t, err)
	list, err := h.ListSnapshots(&abci.ListSnapshotsRequest{})
	require.NoError(t, err)
	require.Len(t, list.Snapshots, 1)
	a := archive{Snapshot: list.Snapshots[0], AppHash: h.LastCommitID().Hash}
	require.Equal(t, height, a.Snapshot.Height)
	for i := uint32(0); i < a.Snapshot.Chunks; i++ {
		chunk, err := h.LoadSnapshotChunk(&abci.LoadSnapshotChunkRequest{Height: height, Format: a.Snapshot.Format, Chunk: i})
		require.NoError(t, err)
		require.NotEmpty(t, chunk.Chunk)
		a.Chunks = append(a.Chunks, chunk.Chunk)
	}
	require.NoError(t, os.WriteFile("snapshot.json", enc(t, a), 0600))
}

// The runner uses a new process and home so no in-memory or on-disk
// contract cache can be reused. Restore the ABCI chunks into an empty DB.
func TestSnapshotRestore(t *testing.T) {
	var s saved
	var a archive
	require.NoError(t, json.Unmarshal(read(t, "restart/pending.json"), &s))
	require.NoError(t, json.Unmarshal(read(t, "snapshot.json"), &a))
	sdk.DefaultBondDenom = "inj"
	h := &host{t: t, home: "restored", hybrid: true, id: wt.Wasm + "-0", now: s.Now, val: s.Val}
	require.NoError(t, json.Unmarshal(read(t, "fixtures/12.json"), &h.f))
	h.open()
	t.Cleanup(func() { require.NoError(t, h.Close()) })
	require.Zero(t, h.LastBlockHeight())
	offer, err := h.OfferSnapshot(&abci.OfferSnapshotRequest{Snapshot: a.Snapshot, AppHash: a.AppHash})
	require.NoError(t, err)
	require.Equal(t, abci.OFFER_SNAPSHOT_RESULT_ACCEPT, offer.Result)
	for i, c := range a.Chunks {
		applied, err := h.ApplySnapshotChunk(&abci.ApplySnapshotChunkRequest{Index: uint32(i), Chunk: c, Sender: "local"})
		require.NoError(t, err)
		require.Equal(t, abci.APPLY_SNAPSHOT_CHUNK_RESULT_ACCEPT, applied.Result)
	}
	require.Equal(t, s.Height, h.LastBlockHeight())
	require.Equal(t, a.AppHash, h.LastCommitID().Hash)
	fmt.Printf("RESTORED ABCI snapshot at height %d from %d chunks\n", s.Height, len(a.Chunks))
	h.pending(s)
	h.block()
	h.update(t, "stake", &wt.ClientMessage{Data: h.f.Stake})
	h.update(t, "observation", &wt.ClientMessage{Data: h.f.AckUpdate})
	h.finish(s)
}
