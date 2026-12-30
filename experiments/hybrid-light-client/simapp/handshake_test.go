package simapp

import (
	"bytes"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/gogoproto/proto"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	connection "github.com/cosmos/ibc-go/v10/modules/core/03-connection/types"
	channel "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	commitment "github.com/cosmos/ibc-go/v10/modules/core/23-commitment/types"
	tm "github.com/cosmos/ibc-go/v10/modules/light-clients/07-tendermint"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
	"testing"
	"time"
)

func choice(n uint64) cbor.Tag { return cbor.Tag{Number: 121 + n, Content: []any{}} }

func TestHandshakeProofs(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	start := loadBlocks(t).start
	state := start.initial(t)
	height := ct.NewHeight(0, start.Height)
	check := func(key string, datum any, value proto.Message) {
		t.Helper()
		root, proof := sparse(t, key, marshal(t, datum))
		id := a.create(t, code, start.Height, state, root)
		verify := func(expected []byte) error {
			return a.module.VerifyMembership(a.ctx, id, height, 0, 0, proof, path(key), expected)
		}
		expected, err := proto.Marshal(value)
		require.NoError(t, err)
		require.NoError(t, verify(expected), key)
		bad := bytes.Clone(expected)
		bad[len(bad)-1] ^= 1
		require.Error(t, verify(bad))
		if _, ok := value.(*tm.ClientState); ok {
			wrapper, err := codectypes.NewAnyWithValue(value)
			require.NoError(t, err)
			raw, err := proto.Marshal(wrapper)
			require.NoError(t, err)
			require.NoError(t, verify(raw))
			wrapper.TypeUrl = "/ibc.lightclients.tendermint.v1.ConsensusState"
			raw, err = proto.Marshal(wrapper)
			require.NoError(t, err)
			require.Error(t, verify(raw))
		}
	}
	check("connections/connection-1",
		data([]byte("07-tendermint-0"), []any{data([]byte("1"), [][]byte{[]byte("ORDER_UNORDERED")})}, choice(3), data([]byte("08-wasm-0"), []byte("connection-0"), data([]byte("ibc"))), 42),
		&connection.ConnectionEnd{ClientId: "07-tendermint-0", Versions: []*connection.Version{{Identifier: "1", Features: []string{"ORDER_UNORDERED"}}},
			State: connection.OPEN, Counterparty: connection.Counterparty{ClientId: "08-wasm-0", ConnectionId: "connection-0", Prefix: commitment.MerklePrefix{KeyPrefix: []byte("ibc")}},
			DelayPeriod: 42,
		})
	check("channelEnds/ports/transfer/channels/channel-0",
		data(choice(3), choice(1), data([]byte("transfer"), []byte("channel-1")), [][]byte{[]byte("connection-1")}, []byte("ics20-1"), 3),
		&channel.Channel{State: channel.OPEN, Ordering: channel.UNORDERED, Counterparty: channel.Counterparty{PortId: "transfer", ChannelId: "channel-1"},
			ConnectionHops: []string{"connection-1"}, Version: "ics20-1",
		})
	now := a.ctx.BlockTime().Add(37 * time.Nanosecond)
	check("clients/07-tendermint-0/consensusStates/1-7", data(now.UnixNano(), hash(nil), data(hash([]byte{1}))),
		&tm.ConsensusState{Timestamp: now, Root: commitment.MerkleRoot{Hash: hash([]byte{1})}, NextValidatorsHash: hash(nil)})
	specs := commitment.GetSDKSpecs()
	var encoded []any
	for _, spec := range specs {
		l, i := spec.LeafSpec, spec.InnerSpec
		flag := uint64(0)
		if spec.PrehashKeyBeforeComparison {
			flag = 1
		}
		encoded = append(encoded, data(
			data(l.Hash, l.PrehashKey, l.PrehashValue, l.Length, append([]byte{}, l.Prefix...)),
			data(i.ChildOrder, i.ChildSize, i.MinPrefixLength, i.MaxPrefixLength, append([]byte{}, i.EmptyChild...), i.Hash),
			spec.MaxDepth, spec.MinDepth, choice(flag)))
	}
	check("clients/07-tendermint-0/clientState",
		data([]byte("probe-1"), data(1, 3), uint64(time.Hour), uint64(24*time.Hour), uint64(time.Minute),
			data(0, 0), data(1, 7), encoded, [][]byte{[]byte("upgrade"), []byte("upgradedIBCState")}),
		&tm.ClientState{ChainId: "probe-1", TrustLevel: tm.Fraction{Numerator: 1, Denominator: 3}, TrustingPeriod: time.Hour,
			UnbondingPeriod: 24 * time.Hour, MaxClockDrift: time.Minute, LatestHeight: ct.NewHeight(1, 7),
			ProofSpecs: specs, UpgradePath: []string{"upgrade", "upgradedIBCState"},
		})
}

// serialisePlutusData encodes nonempty arrays indefinitely and splits this
// 65-byte version into a 64-byte chunk followed by a single byte.
func TestChunkedChannelVersion(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	start := loadBlocks(t).start
	const key = "channelEnds/ports/transfer/channels/channel-0"
	version := bytes.Repeat([]byte("v"), 65)
	chunked := unhex(t, "d8799fd87c80d87a80d8799f487472616e73666572496368616e6e656c2d31ff9f4c636f6e6e656374"+
		"696f6e2d31ff5f58407676767676767676767676767676767676767676767676767676767676767676"+
		"76767676767676767676767676767676767676767676767676767676767676764176ff03ff")
	definite := bytes.Replace(chunked, append(append([]byte{0x5f, 0x58, 64}, version[:64]...), 0x41, 'v', 0xff), marshal(t, version), 1)
	expected, err := proto.Marshal(&channel.Channel{
		State: channel.OPEN, Ordering: channel.UNORDERED,
		Counterparty:   channel.Counterparty{PortId: "transfer", ChannelId: "channel-1"},
		ConnectionHops: []string{"connection-1"}, Version: string(version),
	})
	require.NoError(t, err)
	root, proof := sparse(t, key, chunked)
	otherRoot, otherProof := sparse(t, key, definite)
	require.NotEqual(t, root, otherRoot)
	verify := func(id string, proof []byte) error {
		return a.module.VerifyMembership(a.ctx, id, ct.NewHeight(0, start.Height), 0, 0, proof, path(key), expected)
	}
	id := a.create(t, code, start.Height, start.initial(t), root)
	require.NoError(t, verify(id, proof))
	require.ErrorContains(t, verify(id, otherProof), "proof root mismatch")
	other := a.create(t, code, start.Height, start.initial(t), otherRoot)
	require.NoError(t, verify(other, otherProof))
	require.ErrorContains(t, verify(other, proof), "proof root mismatch")
}
