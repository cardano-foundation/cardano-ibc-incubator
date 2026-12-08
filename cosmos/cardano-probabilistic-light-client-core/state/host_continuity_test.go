package state

import (
	"cosmossdk.io/store/dbadapter"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
	"testing"
	"time"
)

func TestElapsedTimeCannotAuthenticateStake(t *testing.T) {
	private := dbadapter.Store{DB: dbm.NewMemDB()}
	client := ClientState{StorageVersion: StorageVersion, VerificationGeneration: 1}
	ctx := Context{Time: time.Unix(1700000000, 0), Height: 100}
	for _, elapsed := range []time.Duration{0, 6 * time.Hour, 48 * time.Hour, 365 * 24 * time.Hour} {
		ctx.Time = ctx.Time.Add(elapsed)
		require.ErrorIs(t, client.VerifyEpochUsable(ctx, private, 8), ErrEpochContextPending)
		_, err := requireCertifiedStake(private, 1, 8, "root")
		require.ErrorIs(t, err, ErrEpochContextPending)
	}
	private.Set(mithrilStakeRootKey(1, 8), []byte("root"))
	require.NoError(t, client.VerifyEpochUsable(ctx, private, 8))
	_, err := requireCertifiedStake(private, 1, 8, "another root")
	require.ErrorContains(t, err, "differs")
	// Uncertified history from an older binary cannot survive the policy change.
	private.Set(acceptedStakeRootKey(1, 7), []byte("old root"))
	require.ErrorIs(t, client.VerifyEpochUsable(ctx, private, 8), ErrEpochContextPending)
	require.ErrorIs(t, requireReceiptStake(private, 1, &verifiedObservation{}), ErrEpochContextPending)
}
