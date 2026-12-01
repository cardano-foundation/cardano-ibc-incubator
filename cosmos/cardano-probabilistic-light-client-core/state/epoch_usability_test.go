package state

import (
	"encoding/json"
	"github.com/stretchr/testify/require"
	"os"
	"testing"
	"time"
)

func TestEpochUsabilityRequiresCertification(t *testing.T) {
	a := newAnchoredClient(t)
	frames := map[string]*EpochUsability{}
	capture := func(label string, expected EpochUsabilityStatus) {
		t.Helper()
		a.ctx.Height++
		result, err := a.client.EpochUsability(a.ctx, a.private, a.cdc, a.table.Epoch)
		require.NoError(t, err)
		require.Equal(t, expected, result.Status)
		frames[label] = result
	}
	capture("missing", EpochPending)
	a.ctx.Time = a.ctx.Time.Add(7 * time.Hour)
	capture("after_halt", EpochPending)
	capture("certificate_available", EpochPending)
	msg := a.certificates(t, tableRoot(t, a.table))
	a.client.UpdateState(a.ctx, a.cdc, a.private, msg)
	capture("certified", EpochUsable)
	a.stage(t)
	require.NoError(t, a.activateAt(t, a.ctx.Time))
	require.NoError(t, a.activateAt(t, a.ctx.Time))
	require.NotEqual(t, a.base, a.client.CheckpointReference)
	a.client.StorageVersion++
	capture("unsupported", EpochUnsupported)
	a.client.StorageVersion--
	a.ctx.Time = time.Unix(0, int64(a.client.LatestCheckpointTimestamp)).Add(a.client.TrustingPeriod)
	capture("expired", EpochExpired)
	a.client.FrozenHeight = NewHeight(0, 1)
	capture("frozen", EpochFrozen)
	if path := os.Getenv("HERMES_EPOCH_USABILITY_FIXTURE"); path != "" {
		data, err := json.MarshalIndent(struct {
			Responses   map[string]*EpochUsability `json:"responses"`
			Certificate string                     `json:"certificate"`
		}{frames, msg.Certificates[0]}, "", "  ")
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, append(data, '\n'), 0644))
	}
}
