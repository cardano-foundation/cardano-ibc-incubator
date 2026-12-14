package main

import (
	"encoding/json"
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

// Both clients start at the same checkpoint. Keep the same block grouping
// so that differences in signed sizes and gas come from the witness choice.
func (d *boundedDriver) compareOpenings(dir string, full *lc.ProbabilisticHeader) {
	cert, err := os.ReadFile(filepath.Join(dir, "opening-certificate.json"))
	must(err)
	raw, err := os.ReadFile(filepath.Join(dir, "opening-header.json"))
	must(err)
	selected := &lc.ProbabilisticHeader{}
	must(json.Unmarshal(raw, selected))
	d.fullAdmission = true
	for i, header := range []*lc.ProbabilisticHeader{full, selected} {
		label := []string{"full", "opening"}[i]
		id := lc.ModuleName + []string{"-0", "-1"}[i]
		message, err := clienttypes.NewMsgUpdateClient(id, &lc.MithrilStakeCertificates{Certificates: []string{string(cert)}}, d.address)
		must(err)
		d.send("certificate-"+label, message)
		d.forward(id, header, label)
		settled := d.state(id)
		if settled.LatestCheckpointHeight.RevisionHeight != full.AnchorBlock.Height.RevisionHeight || settled.LatestCheckpointBlockHash != full.AnchorBlock.Hash {
			panic("observation did not settle at the expected Cardano block")
		}
		write(filepath.Join(dir, label+"-state.json"), settled)
	}
}
