package state

import core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"

// Logical observations are verified through bounded operations. These limits
// bound the committed workload and individual native witnesses.
const (
	MaxHeaderBlocks            = 128
	MaxBridgeBlocks            = 96
	MaxStakeEntries            = 5000
	MaxBlockCBORBytes          = core.MaxBlockCBORBytes
	MaxHeaderCBORBytes         = core.MaxHeaderCBORBytes
	NativeBlockVerificationGas = uint64(200_000)
)
