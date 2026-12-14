package probabilisticcore

import (
	"encoding/hex"
	"fmt"

	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/deterministic"
)

// PacketDependencies enumerates every input and lane-policy output in a complete
// authenticated body. It selects destination records, not a relayer's delta list.
type PacketInput struct {
	Hash  string
	Index uint32
}

func PacketDependencies(raw, policy []byte) ([]PacketInput, []string, error) {
	if len(policy) != 28 {
		return nil, nil, fmt.Errorf("invalid packet lane policy")
	}
	block, err := DecodeLedgerBlock(raw)
	if err != nil {
		return nil, nil, err
	}
	return PacketDependenciesFromBlock(block, policy)
}

// PacketDependenciesFromBlock reuses an already decoded authenticated body.
func PacketDependenciesFromBlock(block ledger.Block, policy []byte) ([]PacketInput, []string, error) {
	return FullTransactionBlock(block).PacketDependencies(policy)
}

func (block *TransactionBlock) PacketDependencies(policy []byte) ([]PacketInput, []string, error) {
	if block == nil || len(policy) != 28 {
		return nil, nil, fmt.Errorf("invalid packet block or lane policy")
	}
	inputs := []PacketInput{}
	names := map[string]bool{}
	for _, tx := range block.Transactions() {
		for _, input := range tx.Consumed() {
			inputs = append(inputs, PacketInput{input.Id().String(), input.Index()})
		}
		for _, output := range utxoOutputs(tx.Produced()) {
			if assets := output.Assets(); assets != nil {
				for _, name := range assets.Assets(ledger.NewBlake2b224(policy)) {
					if len(name) == 32 {
						names[hex.EncodeToString(name)] = true
					}
				}
			}
		}
	}
	return inputs, deterministic.SortedKeys(names), nil
}
