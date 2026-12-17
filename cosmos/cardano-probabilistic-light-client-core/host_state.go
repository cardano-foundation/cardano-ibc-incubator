package probabilisticcore

import (
	"bytes"
	"fmt"
	"math/big"
	"strings"

	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/ledger/common"
	"github.com/fxamacker/cbor/v2"
)

// HostStateDatum is the on-chain datum carried by the Cardano HostState UTxO.
//
// It is encoded as PlutusData (constructor 0) containing four fields:
// 1) state: HostState
// 2) nft_policy: PolicyId (bytes)
// 3) deployer: VerificationKeyHash (bytes)
// 4) Cardano-owned control state, decoded opaquely
type HostStateDatum struct {
	_         struct{}  `cbor:",toarray"`
	State     HostState `cbor:"0"`
	NftPolicy []byte    `cbor:"1"`
	Deployer  []byte    `cbor:"2"`
	Shutdown  cbor.RawMessage
}

// HostState is the canonical IBC host state committed on Cardano.
// Only the IbcStateRoot field is required for proof verification, but we keep
// the full shape so decoding stays aligned with the on-chain type.
type HostState struct {
	_                    struct{} `cbor:",toarray"`
	Version              uint64
	IbcStateRoot         []byte
	NextClientSequence   uint64
	NextConnectionSeq    uint64
	NextChannelSeq       uint64
	BoundPort            []uint64
	LastUpdateTimeMillis uint64
}

func ExtractIbcStateRootFromHostStateDatum(datumCbor []byte, expectedNftPolicyId []byte) ([]byte, error) {
	var datum HostStateDatum
	if err := cbor.Unmarshal(datumCbor, &datum); err != nil {
		return nil, fmt.Errorf("failed to decode HostState datum: %w", err)
	}

	if len(expectedNftPolicyId) > 0 && !bytes.Equal(datum.NftPolicy, expectedNftPolicyId) {
		return nil, fmt.Errorf("unexpected HostState nft_policy in datum")
	}

	if len(datum.State.IbcStateRoot) != 32 {
		return nil, fmt.Errorf("invalid ibc_state_root length: %d", len(datum.State.IbcStateRoot))
	}

	return datum.State.IbcStateRoot, nil
}

func ExtractIbcStateRootFromAnchorBlock(
	anchorBlockCbor []byte,
	txHash string,
	outputIndex uint32,
	hostStateNftPolicyId []byte,
	hostStateNftTokenName []byte,
) (ibcStateRoot []byte, err error) {
	defer recoverDecodePanic(&ibcStateRoot, &err)
	block, err := DecodeLedgerBlock(anchorBlockCbor)
	if err != nil {
		return nil, fmt.Errorf("failed to decode anchor block: %w", err)
	}
	return ExtractIbcStateRootFromBlock(FullTransactionBlock(block), txHash, outputIndex, hostStateNftPolicyId, hostStateNftTokenName)
}

func ExtractIbcStateRootFromBlock(block *TransactionBlock, txHash string, outputIndex uint32, hostStateNftPolicyId, hostStateNftTokenName []byte) (ibcStateRoot []byte, err error) {
	defer recoverDecodePanic(&ibcStateRoot, &err)
	tx, _, err := findValidHostStateTransactionInBlock(block, txHash)
	if err != nil {
		return nil, err
	}
	return extractIbcStateRootFromTransaction(
		tx,
		txHash,
		outputIndex,
		hostStateNftPolicyId,
		hostStateNftTokenName,
	)
}

func extractIbcStateRootFromTransaction(
	tx ledger.Transaction,
	txHash string,
	outputIndex uint32,
	hostStateNftPolicyId []byte,
	hostStateNftTokenName []byte,
) ([]byte, error) {
	if tx == nil {
		return nil, fmt.Errorf("missing HostState transaction")
	}
	if txHash == "" {
		return nil, fmt.Errorf("missing HostState transaction hash in header")
	}
	if !strings.EqualFold(tx.Hash().String(), txHash) {
		return nil, fmt.Errorf("HostState transaction hash mismatch")
	}
	if !tx.IsValid() {
		return nil, fmt.Errorf("HostState transaction is phase-2 invalid")
	}

	return extractIbcStateRootFromOutputs(
		utxoOutputs(tx.Produced()),
		outputIndex,
		hostStateNftPolicyId,
		hostStateNftTokenName,
	)
}

// ExtractIbcStateRootFromTransactionBody validates only the transaction body.
//
// Deprecated: Transaction-body CBOR does not contain the block's phase-2
// validity flag. Consensus verification must use
// ExtractIbcStateRootFromAnchorBlock instead.
func ExtractIbcStateRootFromTransactionBody(
	txBodyCbor []byte,
	txHash string,
	outputIndex uint32,
	hostStateNftPolicyId []byte,
	hostStateNftTokenName []byte,
) ([]byte, error) {
	if txHash == "" {
		return nil, fmt.Errorf("missing HostState transaction hash in header")
	}
	if len(txBodyCbor) == 0 {
		return nil, fmt.Errorf("missing HostState transaction body CBOR in header")
	}

	txBody, err := DecodeTransactionBody(txBodyCbor)
	if err != nil {
		return nil, fmt.Errorf("failed to decode HostState tx body: %w", err)
	}
	if strings.ToLower(txBody.Id().String()) != strings.ToLower(txHash) {
		return nil, fmt.Errorf("HostState tx body hash mismatch")
	}

	return extractIbcStateRootFromOutputs(
		txBody.Outputs(),
		outputIndex,
		hostStateNftPolicyId,
		hostStateNftTokenName,
	)
}

func extractIbcStateRootFromOutputs(
	outputs []ledger.TransactionOutput,
	outputIndex uint32,
	hostStateNftPolicyId []byte,
	hostStateNftTokenName []byte,
) ([]byte, error) {
	idx := int(outputIndex)
	if idx < 0 || idx >= len(outputs) {
		return nil, fmt.Errorf("HostState output index out of range")
	}

	out := outputs[idx]
	if len(hostStateNftPolicyId) > 0 && len(hostStateNftTokenName) > 0 {
		assets := out.Assets()
		if assets == nil {
			return nil, fmt.Errorf("HostState output has no multi-assets")
		}
		policy := ledger.NewBlake2b224(hostStateNftPolicyId)
		amount := assets.Asset(policy, hostStateNftTokenName)
		if amount == nil || amount.Cmp(big.NewInt(1)) != 0 {
			return nil, fmt.Errorf("HostState output does not contain the expected HostState NFT")
		}
	}

	datum := out.Datum()
	if datum == nil {
		return nil, fmt.Errorf("HostState output has no inline datum")
	}
	return ExtractIbcStateRootFromHostStateDatum(datum.Cbor(), hostStateNftPolicyId)
}

func utxoOutputs(utxos []common.Utxo) []common.TransactionOutput {
	outputs := make([]common.TransactionOutput, 0, len(utxos))
	for _, utxo := range utxos {
		outputs = append(outputs, utxo.Output)
	}
	return outputs
}

func DecodeTransactionBody(data []byte) (ledger.TransactionBody, error) {
	if body, err := ledger.NewConwayTransactionBodyFromCbor(data); err == nil {
		return body, nil
	}
	if body, err := ledger.NewBabbageTransactionBodyFromCbor(data); err == nil {
		return body, nil
	}
	if dijkstraRehearsal {
		if body, err := ledger.NewDijkstraTransactionBodyFromCbor(data); err == nil && len(body.TxSubTransactions.Items()) == 0 {
			return body, nil
		}
	}
	if body, err := ledger.NewAlonzoTransactionBodyFromCbor(data); err == nil {
		return body, nil
	}
	if body, err := ledger.NewMaryTransactionBodyFromCbor(data); err == nil {
		return body, nil
	}
	if body, err := ledger.NewAllegraTransactionBodyFromCbor(data); err == nil {
		return body, nil
	}
	if body, err := ledger.NewShelleyTransactionBodyFromCbor(data); err == nil {
		return body, nil
	}
	return nil, fmt.Errorf("unsupported transaction body CBOR")
}
