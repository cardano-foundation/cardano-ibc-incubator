package simapp

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"time"

	store "cosmossdk.io/store/types"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/state"
	lc "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	transfer "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	ch "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
	"github.com/stretchr/testify/require"
)

func (h *host) update(t *testing.T, c *cost, messages ...exported.ClientMessage) {
	t.Helper()
	var msgs []sdk.Msg
	for _, message := range messages {
		msg, err := ct.NewMsgUpdateClient(h.id, message, h.address.String())
		require.NoError(t, err)
		msgs = append(msgs, msg)
	}
	h.send(t, c, msgs...)
}

func (h *host) observe(t *testing.T, f *comparison, start, end int, hybrid bool) cost {
	var c cost
	if hybrid {
		h.update(t, &c, &wt.ClientMessage{Data: f.observe(t, start, end)})
		return c
	}
	client, ok := h.IBCKeeper.ClientKeeper.GetClientState(h.context(), h.id)
	require.True(t, ok)
	header := &lc.ProbabilisticHeader{
		TrustedHeight: lc.NewHeight(0, uint64(100+start)),
		AnchorBlock:   f.blocks[end-1], BridgeBlocks: f.blocks[start : end-1],
	}
	for i := end; i < end+24; i++ {
		b := *f.blocks[i]
		b.BlockCbor = nil
		b.HeaderCbor = f.headers[i]
		header.DescendantBlocks = append(header.DescendantBlocks, &b)
	}
	if start == 0 {
		header.NewEpochContext = f.next
	}
	steps, id, err := lc.BuildObservationPlan(client.(*lc.ClientState), header, nil, uint64(len(f.genesis)), 4)
	require.NoError(t, err)
	// As in Hermes submit_batched, only adjacent block appends share a
	// transaction. Each contains at most four blocks and each tx four appends.
	for i := 0; i < len(steps); {
		group := []exported.ClientMessage{steps[i]}
		appendBlocks := steps[i].ObservationChunk.Operation == state.ObservationAppendBlocks
		i++
		for appendBlocks && i < len(steps) && len(group) < 4 && steps[i].ObservationChunk.Operation == state.ObservationAppendBlocks {
			group = append(group, steps[i])
			i++
		}
		h.update(t, &c, group...)
	}
	seq := steps[len(steps)-1].ObservationChunk.Sequence
	activate := func() {
		seq++
		chunk := &lc.ObservationChunk{Operation: state.ObservationActivate, SessionId: id, Sequence: seq}
		h.update(t, &c, &lc.ProbabilisticHeader{ObservationChunk: chunk})
	}
	activate()
	if start == 0 {
		// The first activation installs the certified epoch table. Publication
		// takes a second activation of that same completed observation.
		require.Equal(t, ct.NewHeight(0, 100), h.IBCKeeper.ClientKeeper.GetClientLatestHeight(h.context(), h.id))
		activate()
	}
	return c
}

func (h *host) checkCheckpoint(t *testing.T, f *comparison, end int) {
	ctx := h.context()
	expected := f.blocks[end-1]
	height := ct.NewHeight(0, expected.Height.RevisionHeight)
	clients := h.IBCKeeper.ClientKeeper
	require.Equal(t, height, clients.GetClientLatestHeight(ctx, h.id))
	ts, err := h.route.TimestampAtHeight(ctx, h.id, height)
	require.NoError(t, err)
	require.Equal(t, expected.Timestamp, ts)
	cs, found := clients.GetClientConsensusState(ctx, h.id, height)
	require.True(t, found)
	switch record := cs.(type) {
	case *lc.ConsensusState:
		require.Equal(t, expected.Hash, record.AcceptedBlockHash)
		require.Equal(t, expected.Epoch, record.AcceptedEpoch)
		require.Equal(t, f.root, record.IbcStateRoot)
	case *wt.ConsensusState:
		var v struct {
			Root  []byte
			Point struct {
				Hash  []byte
				Epoch uint64
			}
		}
		require.NoError(t, json.Unmarshal(record.Data, &v))
		require.Equal(t, expected.Hash, hex.EncodeToString(v.Point.Hash))
		require.Equal(t, expected.Epoch, v.Point.Epoch)
		require.Equal(t, f.root, v.Root)
	default:
		t.Fatalf("unexpected consensus type %T", cs)
	}
	require.NoError(t, h.route.VerifyMembership(ctx, h.id, height, 0, 0, f.proof, path(packetKey), ch.CommitPacket(f.recv)))
	require.Error(t, h.route.VerifyMembership(ctx, h.id, height, 0, 0, f.proof, path(packetKey), hash(nil)))
	require.NoError(t, h.route.VerifyNonMembership(ctx, h.id, height, 0, 0, f.absent, path(receiptKey)))
	require.Error(t, h.route.VerifyNonMembership(ctx, h.id, height, 0, 0, f.absent, path(packetKey)))
}

func runComparison(t *testing.T, f *comparison, key *secp256k1.PrivKey, hybrid bool) map[string]cost {
	h := newHost(t, f, key, hybrid)
	var cert, epoch, recv, timeout cost
	if hybrid {
		h.update(t, &cert, &wt.ClientMessage{Data: certMsg(t, f.cert)})

	} else {
		h.update(t, &cert, &lc.MithrilStakeCertificates{Certificates: []string{f.rawCert}})
	}
	if f.vector != nil {
		client, ok := h.IBCKeeper.ClientKeeper.GetClientState(h.context(), h.id)
		require.True(t, ok)
		next := f.vector.next
		if hybrid {
			var got struct {
				Anchor struct {
					Epoch           uint64
					AVK, Parameters string
				}
				Root []byte `json:"next_root"`
			}
			require.NoError(t, json.Unmarshal(client.(*wt.ClientState).Data, &got))
			require.Equal(t, next.Epoch, got.Anchor.Epoch)
			require.Equal(t, next.AggregateVerificationKey, got.Anchor.AVK)
			require.Equal(t, next.ProtocolParametersHash, got.Anchor.Parameters)
			require.Equal(t, f.vector.root, got.Root)
		} else {
			got := client.(*lc.ClientState)
			require.Equal(t, next.Epoch, got.MithrilEpoch)
			require.Equal(t, next.AggregateVerificationKey, got.MithrilAggregateVerificationKey)
			require.Equal(t, next.ProtocolParametersHash, got.MithrilProtocolParametersHash)
		}
		return map[string]cost{"certificate": cert}
	}
	if hybrid {
		h.update(t, &epoch, &wt.ClientMessage{Data: f.stake})
	}
	first := h.observe(t, f, 0, 1, hybrid)
	first.add(epoch)
	first.add(cert)
	h.checkCheckpoint(t, f, 1)
	empty := h.observe(t, f, 1, 2, hybrid)
	h.checkCheckpoint(t, f, 2)
	one := h.observe(t, f, 2, 3, hybrid)
	h.checkCheckpoint(t, f, 3)
	four := h.observe(t, f, 3, 7, hybrid)
	h.checkCheckpoint(t, f, 7)
	large := h.observe(t, f, 7, 8, hybrid)
	h.checkCheckpoint(t, f, 8)
	height := ct.NewHeight(0, 108)
	// Isolate proof cost from application and transaction costs. No fee is
	// attributed to these read-only calls.
	measureProof := func(verify func(sdk.Context) error) cost {
		ctx, _ := h.context().CacheContext()
		ctx = ctx.WithGasMeter(store.NewGasMeter(state.MaxVerificationWorkGas))
		start := time.Now()
		err := verify(ctx)
		elapsed := time.Since(start)
		require.NoError(t, err)
		return cost{Gas: ctx.GasMeter().GasConsumed(), ProofUS: elapsed.Microseconds()}
	}
	value := ch.CommitPacket(f.recv)
	membership := measureProof(func(ctx sdk.Context) error {
		return h.route.VerifyMembership(ctx, h.id, height, 0, 0, f.proof, path(packetKey), value)
	})
	absence := measureProof(func(ctx sdk.Context) error {
		return h.route.VerifyNonMembership(ctx, h.id, height, 0, 0, f.absent, path(receiptKey))
	})
	h.send(t, &recv, ch.NewMsgRecvPacket(f.recv, f.proof, height, h.address.String()))
	voucher := transfer.NewDenom("lovelace", transfer.NewHop("transfer", "channel-0")).IBCDenom()
	require.Equal(t, int64(100), h.BankKeeper.GetBalance(h.context(), h.address, voucher).Amount.Int64())
	h.sendWithDelta(t, &timeout, 100, ch.NewMsgTimeout(f.timeout, 1, f.absent, height, h.address.String()))
	require.False(t, h.IBCKeeper.ChannelKeeper.HasPacketCommitment(h.context(), "transfer", "channel-0", 1))
	return map[string]cost{
		"epoch_including_certificate": first,
		"empty":                       empty, "one": one, "four": four, "large": large,
		"membership": membership, "non_membership": absence,
		"recv": recv, "timeout": timeout,
	}
}

func (c *cost) add(d cost) {
	c.Gas += d.Gas
	c.Fee += d.Fee
	c.Transactions += d.Transactions
	c.Bytes += d.Bytes
	c.FinalizeUS += d.FinalizeUS
	c.CheckUS += d.CheckUS
	c.MaxTxGas = max(c.MaxTxGas, d.MaxTxGas)
	c.MaxGasWanted = max(c.MaxGasWanted, d.MaxGasWanted)
}

// A trial replays a complete history on a fresh app. Gas, fees and signed
// transaction sizes must repeat exactly for the fixed evidence in this run.
func median(t *testing.T, results []cost) cost {
	first := results[0]
	var finalize, check, proof []int64
	for _, r := range results {
		finalize = append(finalize, r.FinalizeUS)
		check = append(check, r.CheckUS)
		proof = append(proof, r.ProofUS)
		r.FinalizeUS, r.CheckUS, r.ProofUS = first.FinalizeUS, first.CheckUS, first.ProofUS
		require.Equal(t, first, r)
	}
	slices.Sort(finalize)
	slices.Sort(check)
	slices.Sort(proof)
	i := len(results) / 2
	first.FinalizeUS, first.CheckUS, first.ProofUS = finalize[i], check[i], proof[i]
	return first
}

func TestComparison(t *testing.T) {
	key := secp256k1.GenPrivKeyFromSecret([]byte("comparison"))
	report := os.Getenv("HYBRID_REPORT")
	trials := 1
	sizes := []int{12}
	if report != "" {
		trials = 11
		sizes = append(sizes, 2500, state.MaxStakeEntries)
	}
	rows := map[string]map[string]cost{}
	run := func(t *testing.T, size int, vector *stake) {
		rows[t.Name()] = map[string]cost{}
		f := sharedFixture(t, size, sdk.AccAddress(key.PubKey().Address()).String(), vector)
		results := map[string][]cost{}
		start := 0
		if trials > 1 {
			start = -1
		}
		for i := start; i < trials; i++ {
			for _, hybrid := range []bool{i%2 == 0, i%2 != 0} {
				backend := "native"
				if hybrid {
					backend = "hybrid"
				}
				if !t.Run(fmt.Sprintf("%s-%d", backend, i), func(t *testing.T) {
					trial := runComparison(t, f, key, hybrid)
					if i >= 0 {
						for name, c := range trial {
							k := backend + "/" + name
							results[k] = append(results[k], c)
						}
					}
				}) {
					return
				}
			}
		}
		for k, v := range results {
			require.Len(t, v, trials)
			c := median(t, v)
			t.Logf("%s %+v", k, c)
			rows[t.Name()][k] = c
		}
	}
	for _, epoch := range []int{661, 671} {
		t.Run(fmt.Sprintf("mainnet-%d", epoch), func(t *testing.T) {
			s := loadStake(t, epoch)
			run(t, 12, &s)
		})
	}
	for _, size := range sizes {
		t.Run(fmt.Sprintf("%d-pools", size), func(t *testing.T) {
			run(t, size, nil)
		})
	}
	if report != "" && !t.Failed() {
		data, err := json.MarshalIndent(obj{
			"os": runtime.GOOS, "arch": runtime.GOARCH, "go": runtime.Version(),
			"gomaxprocs": runtime.GOMAXPROCS(0), "trials": trials, "gas_price": gasPrice, "adjustment": "1.2",
			"contract_sha256": fmt.Sprintf("%x", sha256.Sum256(read(t, "../contract/target/v2.wasm"))),
			"results":         rows,
		}, "", "  ")
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(filepath.Dir(report), "transactions.json"), append(data, '\n'), 0644))
	}
}
