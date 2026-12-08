package mithriltest

import (
	"strings"
	"testing"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	"github.com/stretchr/testify/require"
)

func TestSignedStakeCertificatesVerify(t *testing.T) {
	first, err := NewNetwork(100, 200, 300, 400, 500)
	require.NoError(t, err)
	second, err := NewNetwork(700, 800, 900)
	require.NoError(t, err)
	rootA, rootB := strings.Repeat("ab", 32), strings.Repeat("cd", 32)
	certificateA, err := first.StakeCertificate(10, second, rootA)
	require.NoError(t, err)
	certificateB, err := second.StakeCertificate(11, second, rootB)
	require.NoError(t, err)

	next, distributions, err := mithril.VerifyCertificates(first.Anchor(10), []string{certificateA, certificateB})
	require.NoError(t, err)
	require.Equal(t, second.Anchor(12), next)
	require.Equal(t, []mithril.StakeDistribution{{Epoch: 9, MerkleRoot: rootA}, {Epoch: 10, MerkleRoot: rootB}}, distributions)

	// A certificate signed by keys the anchor does not name is rejected.
	forged, err := second.StakeCertificate(10, second, rootA)
	require.NoError(t, err)
	_, _, err = mithril.VerifyCertificates(first.Anchor(10), []string{forged})
	require.ErrorIs(t, err, mithril.ErrInvalidCertificate)
}

// Each certificate fits by itself. A standalone batch must share its budget
// across epochs even when its caller does not pass a meter.
func TestStandaloneCertificateChainSharesOneBudget(t *testing.T) {
	network, err := NewNetwork(100, 200, 300)
	require.NoError(t, err)
	start := network.Anchor(10)
	root := strings.Repeat("ab", 32)
	var charged uint64
	meter := crypto.NewMeter(func(gas uint64, _ string) { charged += gas })
	var chain []string
	for epoch := start.Epoch; charged <= crypto.VerificationGasLimit; epoch++ {
		before := charged
		certificate, err := network.StakeCertificate(epoch, network, root)
		require.NoError(t, err)
		_, _, err = mithril.VerifyCertificateWithMeter(network.Anchor(epoch), []byte(certificate), meter)
		require.NoError(t, err)
		require.GreaterOrEqual(t, charged-before, crypto.CertificateBaseGas)
		chain = append(chain, certificate)
	}
	_, _, err = mithril.VerifyCertificates(start, chain)
	require.ErrorIs(t, err, crypto.ErrVerificationBudget)
	_, _, err = mithril.VerifyCertificatesWithMeter(start, chain, crypto.NewLimitedMeter(charged))
	require.NoError(t, err)
	_, _, err = mithril.VerifyCertificatesWithMeter(start, chain, crypto.NewLimitedMeter(charged-1))
	require.ErrorIs(t, err, crypto.ErrVerificationBudget)
}
