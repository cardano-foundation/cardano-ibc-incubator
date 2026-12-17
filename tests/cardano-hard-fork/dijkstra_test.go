//go:build cardano_dijkstra_rehearsal

package main

import (
	_ "embed"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

func TestDijkstraBoundaryOpenings(t *testing.T) {
	pair := strings.Fields(boundary)
	require.Len(t, pair, 2)
	var fields [2][]cbor.RawMessage
	for i, typ := range []uint{ledger.BlockTypeConway, ledger.BlockTypeDijkstra} {
		raw, err := hex.DecodeString(pair[i])
		require.NoError(t, err)
		item, err := inspect(typ, raw, nil)
		require.NoError(t, err)
		require.Empty(t, item.Failure)
		wire, err := core.EncodeBlockOpening(raw)
		require.NoError(t, err)
		_, err = cbor.DecodeExact(wire, &fields[i])
		require.NoError(t, err)
	}
	// Both headers advertise protocol 12. Neither authenticates the other
	// format's empty body even though both candidates decode as envelopes.
	fields[0][1], fields[1][1] = fields[1][1], fields[0][1]
	for _, parts := range fields {
		raw, err := cbor.Encode(parts)
		require.NoError(t, err)
		env, err := core.DecodeOpeningEnvelope(raw)
		require.NoError(t, err)
		_, err = env.DecodeBody()
		require.ErrorContains(t, err, "commitment mismatch")
	}
}

//go:embed dijkstra_block.hex
var cancellation string

// Block 116 from tests/cardano-hard-fork/evidence/dijkstra-continuous.json.
// The nonce comes from cardano-cli query protocol-state in epoch 2.
// This local network has one producer and an active slot coefficient of 1/2.
func TestDijkstraSignedCancellation(t *testing.T) {
	raw, err := hex.DecodeString(strings.TrimSpace(cancellation))
	require.NoError(t, err)
	nonce, err := hex.DecodeString("19757649d32c7b8078e5fefb9403db68a1a4573f89cab13b3166ac218f4034c3")
	require.NoError(t, err)
	params := core.PraosLeaderEligibilityParameters{
		StakeNumerator: 1, StakeDenominator: 1,
		ActiveSlotNumerator: 1, ActiveSlotDenominator: 2,
	}
	wire, err := core.EncodeBlockOpening(raw)
	require.NoError(t, err)
	env, err := core.DecodeOpeningEnvelope(wire)
	require.NoError(t, err)
	valid, _, err := core.VerifyNativeHeader(env.Header(), nonce, 129600, 60, params)
	require.NoError(t, err)
	require.True(t, valid)
	opened, err := env.DecodeBody()
	require.NoError(t, err)
	block, err := core.DecodeLedgerBlock(raw)
	require.NoError(t, err)
	require.Equal(t, ledger.BlockTypeDijkstra, block.Type())
	require.Equal(t, env.Header().Hash(), block.Hash())
	valid, _, err = core.VerifyNativeBlock(block, nonce, 129600, 60, params)
	require.NoError(t, err)
	require.True(t, valid)
	const cancel = "e231cc417624a01f69284b257c5cd3760c9d6b4f857026b96b81def3e69cf0f7"
	require.Len(t, block.Transactions(), 1)
	txBody, err := opened.HostStateTxBody(cancel)
	require.NoError(t, err)
	hash := blake2b.Sum256(txBody)
	require.Equal(t, cancel, hex.EncodeToString(hash[:]))
}
