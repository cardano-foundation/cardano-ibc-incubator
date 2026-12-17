package state

import (
	"bytes"
	"encoding/hex"
	"testing"
	"time"

	"cosmossdk.io/store/dbadapter"
	storetypes "cosmossdk.io/store/types"
	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/kes"
	"github.com/blinklabs-io/gouroboros/ledger"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/stretchr/testify/require"
)

// Keep the entire update in epoch 7. The first checkpoint's settlement
// descendants all precede the first changed block.
const (
	upgradeBase       = 904
	beforeUpgrade     = 909
	firstChangedBlock = beforeUpgrade + DefaultThresholdDepth + 1
	afterUpgrade      = firstChangedBlock + 5
)

// Reuse the multi-pool fixture's VRF proofs, slots and transaction bodies.
// Changing the header changes the signed bytes and every
// subsequent parent hash. Only the deterministic fixture keys can sign them.
func signedUpgradeFixture(
	t *testing.T,
	prepare func(*ledger.BabbageBlockHeader, []cbor.RawMessage) []cbor.RawMessage,
	afterSigning func(*ledger.BabbageBlockHeader),
) *compactExpiryFixture {
	t.Helper()
	evidence := savedNativeBoundary(t, "limit")
	h := evidence.Header
	h.NewEpochContext = nil
	keys := make(map[string]*kes.SecretKey)
	for i := range evidence.Client.EpochStakeDistribution {
		key, public, err := kes.KeyGen(6, bytes.Repeat([]byte{byte(i + 41)}, 32))
		require.NoError(t, err)
		keys[string(public)] = key
	}
	blocks := h.BridgeBlocks[:afterUpgrade+DefaultThresholdDepth-upgradeBase]
	require.Equal(t, uint64(upgradeBase), evidence.Client.LatestCheckpointHeight.RevisionHeight)
	previous := evidence.Client.LatestCheckpointBlockHash
	for _, block := range blocks {
		require.Equal(t, evidence.Client.CurrentEpoch, block.Epoch)
		var fields []cbor.RawMessage
		_, err := cbor.DecodeExact(block.BlockCbor, &fields)
		require.NoError(t, err)
		header, err := ledger.NewBabbageBlockHeaderFromCbor(fields[0])
		require.NoError(t, err)
		prev, err := hex.DecodeString(previous)
		require.NoError(t, err)
		header.Body.PrevHash = ledger.NewBlake2b256(prev)
		fields = prepare(header, fields)
		key := keys[string(header.Body.OpCert.HotVkey)]
		require.NotNil(t, key)
		body, err := cbor.Encode(header.Body)
		require.NoError(t, err)
		header.Signature, err = kes.Sign(key, 0, body)
		require.NoError(t, err)
		if afterSigning != nil {
			afterSigning(header)
		}
		fields[0], err = cbor.Encode(header)
		require.NoError(t, err)
		block.BlockCbor, err = cbor.Encode(fields)
		require.NoError(t, err)
		signed, err := ledger.NewBabbageBlockHeaderFromCbor(fields[0])
		require.NoError(t, err)
		block.Hash = signed.Hash().String()
		previous = block.Hash
	}
	h.BridgeBlocks = blocks[:afterUpgrade-upgradeBase-1]
	h.AnchorBlock = blocks[afterUpgrade-upgradeBase-1]
	h.DescendantBlocks = blocks[afterUpgrade-upgradeBase:]
	evidence.Client.TrustingPeriod = 48 * time.Hour
	shared := dbadapter.Store{DB: dbm.NewMemDB()}
	private := dbadapter.Store{DB: dbm.NewMemDB()}
	start := time.Unix(0, int64(evidence.Consensus.Timestamp))
	ctx := Context{Time: start, Height: 100, SelfHeight: NewHostHeight(0, 100), Snapshots: func() (storetypes.KVStore, error) { return shared, nil }}
	cdc := jsonTestCodec{}
	client, _, err := initializeTrusted(t, ctx, cdc, private, evidence.Client, evidence.Consensus)
	require.NoError(t, err)
	ctx.Time = time.Unix(0, int64(blocks[len(blocks)-1].Timestamp)).Add(time.Hour)
	return &compactExpiryFixture{ctx, cdc, private, shared, client, evidence, start}
}

func (f *compactExpiryFixture) advanceUpgrade(t *testing.T, h *ProbabilisticHeader) {
	t.Helper()
	namespace := bytes.Clone(f.client.StorageNamespace)
	plan := f.stage(t, h, nil)
	runObservationStep(t, f.ctx, f.cdc, f.private, f.client, f.activation(t, plan))
	client, ok := GetClientState(f.private, f.cdc)
	require.True(t, ok)
	require.Equal(t, h.AnchorBlock.Hash, client.LatestCheckpointBlockHash)
	require.Equal(t, h.AnchorBlock.Height.RevisionHeight, client.LatestCheckpointHeight.RevisionHeight)
	require.Equal(t, namespace, client.StorageNamespace)
	f.client = client
}
