package simapp

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"testing"
	"time"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/mithriltest"
	"github.com/cosmos/cosmos-sdk/types/bech32"
	wt "github.com/cosmos/ibc-go/modules/light-clients/08-wasm/v10/types"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
	"github.com/stretchr/testify/require"
)

// The pinned certificate supplies the trusted test key. The distribution
// and signed successor key are real. The other checkpoint fields are local.
func mainnetBootstrap(t *testing.T) (checkpoint, obj, [][]any, []byte) {
	signed := certificate(t, 660)
	require.Equal(t, "ddbd517178d5cd2bc3f8dd587171518bbe51f95745243d4e6737c77daa7acc26", fmt.Sprintf("%x", sha256.Sum256(signed)))
	proof, key, params := project(t, signed)
	var dist struct {
		Epoch  uint64
		Stakes map[string]uint64 `json:"stake_distribution"`
	}
	readGzip(t, dataDir+"mithril/mainnet-stake-distribution-659.json.gz", &dist)
	require.Equal(t, uint64(659), dist.Epoch)
	require.Len(t, dist.Stakes, 2671)
	pools := distributionPools(t, dist.Stakes)
	c := loadBlocks(t).start
	init := checkpointState(c, 661, pools)
	init["anchor"] = obj{"epoch": 660, "avk": key, "parameters": params}
	init["certificate"] = proof
	return c, init, pools, proof
}

func TestMainnetBootstrap(t *testing.T) {
	c, init, pools, proof := mainnetBootstrap(t)
	a := newApp(t)
	code := a.store(t, "v2")
	ctx, commit := a.trial()
	id, err := a.createClient(t, ctx, code, c.Height, encode(t, init), c.Hash)
	require.NoError(t, err)
	require.Equal(t, 1, a.stats.Queries)
	t.Logf("mainnet bootstrap: %d pools, %d gas, %d host query bytes", len(pools), ctx.GasMeter().GasConsumed(), a.stats.QueryBytes)
	commit()
	a.checkConsensus(t, id, c.Height, c.Hash)
	successor, avk, parameters := project(t, certificate(t, 661))
	var stored struct {
		Anchor   json.RawMessage
		NextRoot []byte `json:"next_root"`
	}
	require.NoError(t, json.Unmarshal(a.client(t, id).Data, &stored))
	require.JSONEq(t, string(encode(t, obj{"epoch": 661, "avk": avk, "parameters": parameters})), string(stored.Anchor))
	require.Nil(t, stored.NextRoot)
	rejectUpdate(t, a, id, certMsg(t, proof), "wrong epoch")
	require.NoError(t, a.update(id, certMsg(t, successor)))
	pools[0][1] = pools[0][1].(uint64) + 1
	rejectBootstrap(t, a, code, c.Height, encode(t, init), "stake table differs")
}

func rejectBootstrap(t *testing.T, a *app, code []byte, height uint64, initial []byte, reason string) {
	t.Helper()
	sequence := a.clients.GetNextClientSequence(a.ctx)
	id := ct.FormatClientIdentifier(wt.Wasm, sequence)
	ctx, _ := a.trial()
	_, err := a.createClient(t, ctx, code, height, initial, make([]byte, 32))
	require.ErrorContains(t, err, reason)
	// Even the unsuccessful transaction's private cache must have no checkpoint.
	it := a.clients.ClientStore(ctx, id).Iterator(nil, nil)
	defer it.Close()
	require.False(t, it.Valid())
	require.Equal(t, sequence, a.clients.GetNextClientSequence(a.ctx))
	require.Empty(t, clientContents(a.clients.ClientStore(a.ctx, id)))
}

func TestBootstrapRequiresCertificate(t *testing.T) {
	f := signedChain(t)
	other, err := mithriltest.NewNetwork(200, 300, 400)
	require.NoError(t, err)
	for _, version := range []string{"v1", "v2"} {
		a := newApp(t)
		code := a.store(t, version)
		for _, tc := range []struct{ name, reason string }{
			{"missing", "certificate"}, {"unsigned root", "stake_root"}, {"wrong anchor epoch", "invalid bootstrap cursor"},
			{"wrong signer", "native verification rejected"}, {"future certificate", "wrong epoch"},
			{"different stake", "stake table differs"}, {"wrong distribution epoch", "wrong epoch"},
			{"changed successor", "native verification rejected"}, {"invalid signature", "native verification rejected"},
			{"oversize signature", "oversize STM query"},
		} {
			t.Run(version+"/"+tc.name, func(t *testing.T) {
				init := initialState(t, f.initial)
				anchor := init["anchor"].(obj)
				switch tc.name {
				case "missing":
					delete(init, "certificate")
				case "unsigned root":
					delete(init, "certificate")
					init["stake_root"] = f.genesisRoot
				case "wrong anchor epoch":
					anchor["epoch"] = 7
				case "wrong signer":
					init["anchor"] = anchorState(other.Anchor(6))
				case "future certificate":
					init["certificate"] = f.cert
				case "different stake":
					init["pools"].([]any)[0].([]any)[1] = 101
				default:
					raw, err := base64.StdEncoding.DecodeString(init["certificate"].(string))
					require.NoError(t, err)
					var cert obj
					require.NoError(t, json.Unmarshal(raw, &cert))
					switch tc.name {
					case "wrong distribution epoch":
						cert["cardano_stake_distribution_epoch"] = "6"
					case "changed successor":
						cert["next_aggregate_verification_key"] = other.AggregateVerificationKey
					case "invalid signature":
						cert["multi_signature"] = []byte{0}
					case "oversize signature":
						cert["multi_signature"] = make([]byte, 47251)
					}
					init["certificate"] = encode(t, cert)
				}
				rejectBootstrap(t, a, code, 100, encode(t, init), tc.reason)
			})
		}
		// The same client ID remains usable after all the rejected attempts.
		id := a.create(t, code, 100, f.initial, make([]byte, 32))
		require.Equal(t, ct.FormatClientIdentifier(wt.Wasm, 0), id)
		f.install(t, a, id)
	}
}

// The bootstrap certificate remains challengeable after the next key
// has been installed. Changing the distribution needs a valid signature.
func TestBootstrapConflict(t *testing.T) {
	a := newApp(t)
	f := signedChain(t)
	id := a.create(t, a.store(t, "v2"), 100, f.initial, make([]byte, 32))
	f.install(t, a, id)
	challenge := func(cert any) []byte {
		return encode(t, obj{"challenge_certificate": obj{"epoch": 6, "certificate": cert}})
	}
	original := initialState(t, f.initial)["certificate"]
	rejectUpdate(t, a, id, challenge(original), "identical certified message")
	conflict := obj{}
	certify(t, conflict, f.signers, f.signers.Anchor(7), hash(nil))
	invalid := initialState(t, conflict["certificate"].([]byte))
	invalid["multi_signature"] = []byte{0}
	rejectUpdate(t, a, id, challenge(encode(t, invalid)), "native verification rejected")
	require.NoError(t, a.update(id, challenge(conflict["certificate"])))
	require.Equal(t, exported.Frozen, a.module.Status(a.ctx, id))
}

func TestPruneCertificateWithLastEpochCheckpoint(t *testing.T) {
	a := newApp(t)
	f := signedChain(t)
	id := a.create(t, a.store(t, "v2"), 100, f.initial, make([]byte, 32))
	f.install(t, a, id)
	h := f.history(t, nil, 12, 1)
	require.NoError(t, a.update(id, h.observe(t, 0, 6)))
	a.ctx = a.ctx.WithBlockTime(a.ctx.BlockTime().Add(48*time.Hour - 30*time.Second))
	require.NoError(t, a.update(id, encode(t, obj{"prune": obj{"height": 100}})))
	challenge := func(epoch int, cert any) []byte {
		return encode(t, obj{"challenge_certificate": obj{"epoch": epoch, "certificate": cert}})
	}
	rejectUpdate(t, a, id, challenge(6, initialState(t, f.initial)["certificate"]), "missing snapshot")
	rejectUpdate(t, a, id, challenge(7, f.cert), "identical certified message")
}

func distributionPools(t *testing.T, stakes map[string]uint64) [][]any {
	t.Helper()
	names := make([]string, 0, len(stakes))
	for name := range stakes {
		names = append(names, name)
	}
	sort.Strings(names)
	var pools [][]any
	for _, name := range names {
		hrp, raw, err := bech32.DecodeAndConvert(name)
		require.NoError(t, err)
		require.Equal(t, "pool", hrp)
		pools = append(pools, []any{raw, stakes[name], obj{"transition": obj{}}})
	}
	return pools
}
