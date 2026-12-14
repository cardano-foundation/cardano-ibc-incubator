package state

import (
	probabilisticcore "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
)

func anchorBody(block *ProbabilisticBlock) (*probabilisticcore.TransactionBlock, error) {
	if err := validateProbabilisticBlockWitness(block, "anchor", true); err != nil {
		return nil, err
	}
	if len(block.OpeningCbor) > 0 {
		env, err := probabilisticcore.DecodeOpeningEnvelope(block.OpeningCbor)
		if err != nil {
			return nil, err
		}
		return env.DecodeBody()
	}
	full, err := probabilisticcore.DecodeLedgerBlock(block.BlockCbor)
	return probabilisticcore.FullTransactionBlock(full), err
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
