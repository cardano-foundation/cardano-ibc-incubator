package main

import (
	"os"
	"path/filepath"

	lc "github.com/InjectiveLabs/injective-core/injective-chain/modules/cardano-probabilistic-light-client"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	clienttypes "github.com/cosmos/ibc-go/v8/modules/core/02-client/types"
)

// Prepare this certificate in the same process that signs the bootstrap.
func writeOpeningCertificate(dir string, context *lc.EpochContext) {
	var table []mithril.StakeEntry
	for _, entry := range context.StakeDistribution {
		table = append(table, mithril.StakeEntry{PoolID: entry.PoolId, Stake: entry.Stake})
	}
	root, err := mithril.StakeDistributionRoot(table)
	must(err)
	cert, err := localMithril.StakeCertificate(context.Epoch-1, localMithril, root)
	must(err)
	must(os.WriteFile(filepath.Join(dir, "opening-certificate.json"), []byte(cert), 0600))
}

func (d *boundedDriver) runOpeningBenchmark(dir, id string, header *lc.ProbabilisticHeader) {
	cert, err := os.ReadFile(filepath.Join(dir, "opening-certificate.json"))
	must(err)
	message, err := clienttypes.NewMsgUpdateClient(id, &lc.MithrilStakeCertificates{Certificates: []string{string(cert)}}, d.address)
	must(err)
	d.fullAdmission = true
	d.send("certificate", message)
	d.forward(id, header, "observation")
	settled := d.state(id)
	if settled.LatestCheckpointHeight.RevisionHeight != header.AnchorBlock.Height.RevisionHeight || settled.LatestCheckpointBlockHash != header.AnchorBlock.Hash {
		panic("observation did not settle at the expected Cardano block")
	}
	write(filepath.Join(dir, "final-state.json"), settled)
}
