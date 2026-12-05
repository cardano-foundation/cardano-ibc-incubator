package probabilistic

import (
	"github.com/stretchr/testify/require"
	"testing"
	"time"
)

func TestCertifiedStakeRejectsOmittedPoolBeforeActivation(t *testing.T) {
	fixture := capacityEvidence(t, "control")
	app, ctx, _ := newBoundaryTestApp(t, time.Unix(0, int64(fixture.Consensus.Timestamp)))
	private := app.IBCKeeper.ClientKeeper.ClientStore(ctx, ModuleName+"-0")
	client, _, err := initializeTrusted(t, ctx, app.AppCodec(), private, fixture.Client, fixture.Consensus)
	require.NoError(t, err)
	certifyTestEpoch(t, ctx, app.AppCodec(), private, client, fixture.Header.NewEpochContext)
	encoded, err := fixture.Header.Marshal()
	require.NoError(t, err)
	var header ProbabilisticHeader
	require.NoError(t, header.Unmarshal(encoded))
	header.NewEpochContext.StakeDistribution = header.NewEpochContext.StakeDistribution[1:]
	var total uint64
	for _, row := range header.NewEpochContext.StakeDistribution {
		total += row.Stake
	}
	for _, row := range header.NewEpochContext.StakeDistribution {
		row.RelativeStakeDenominator = total
	}
	steps, _, err := BuildObservationPlan(client, &header, nil, 13, 4)
	require.NoError(t, err)
	for _, step := range steps {
		err := client.VerifyClientMessage(ctx, app.AppCodec(), private, step)
		if err != nil {
			require.ErrorContains(t, err, "differs from the Mithril-certified distribution")
			require.Equal(t, fixture.Client.CurrentEpoch, client.CurrentEpoch)
			return
		}
		client.UpdateState(ctx, app.AppCodec(), private, step)
	}
	t.Fatal("omitted pool was not rejected")
}
