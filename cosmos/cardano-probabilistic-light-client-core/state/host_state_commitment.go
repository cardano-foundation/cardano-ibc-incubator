package state

import (
	probabilisticcore "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
)

func anchorBody(block *ProbabilisticBlock) (*probabilisticcore.TransactionBlock, error) {
	if err := validateProbabilisticBlockWitness(block, "anchor", true); err != nil {
		return nil, err
	}
	return probabilisticcore.DecodeBlockOpening(block.BlockCbor)
}

func (cs ClientState) ExtractIbcStateRootFromHostStateTx(header *ProbabilisticHeader) ([]byte, error) {
	body, err := anchorBody(header.AnchorBlock)
	if err != nil {
		return nil, hostStateExtractionError(err)
	}
	ibcStateRoot, err := probabilisticcore.ExtractIbcStateRootFromBlock(
		body,
		header.HostStateTxHash,
		header.HostStateTxOutputIndex,
		cs.HostStateNftPolicyId,
		cs.HostStateNftTokenName,
	)
	if err != nil {
		return nil, hostStateExtractionError(err)
	}
	return ibcStateRoot, nil
}
