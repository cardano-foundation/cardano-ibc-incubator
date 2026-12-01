package state

import (
	"github.com/stretchr/testify/require"
	"testing"
	"time"
)

func TestObservationExpiryDoesNotRequireHostHooks(t *testing.T) {
	f := newSnapshotExpiryFixture(t)
	plan, err := BuildObservationPlan(f.client, f.evidence.Header, nil, 13, 4)
	require.NoError(t, err)
	runObservationStep(t, f.ctx, f.cdc, f.private, f.client, plan.Steps[0])
	session, err := loadObservationSession(f.shared, f.client, plan.SessionID[:])
	require.NoError(t, err)
	require.Equal(t, uint64(f.ctx.Time.Add(observationSessionLifetime).UnixNano()), session.ExpiresAt)
	f.ctx.Time = f.ctx.Time.Add(observationSessionLifetime - time.Nanosecond)
	expired, err := session.expired(f.ctx)
	require.NoError(t, err)
	require.False(t, expired)
	f.ctx.Time = f.ctx.Time.Add(time.Nanosecond)
	expired, err = session.expired(f.ctx)
	require.NoError(t, err)
	require.True(t, expired)
	require.ErrorContains(t, f.client.VerifyClientMessage(f.ctx, f.cdc, f.private, plan.Steps[1]), "expired")
}
