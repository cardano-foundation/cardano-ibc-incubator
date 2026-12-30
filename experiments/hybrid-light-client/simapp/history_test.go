package simapp

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"testing"

	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/cosmos/cosmos-sdk/types/bech32"
	"github.com/golang/snappy"
	"github.com/stretchr/testify/require"
)

// Change only insignificant JSON whitespace to exercise a valid signature
// outside the Snappy envelope without changing the signed message or witness.
func TestCertificateFallback(t *testing.T) {
	s := loadStake(t, 661)
	parts := initialState(t, s.projected)
	blob, err := base64.StdEncoding.DecodeString(parts["multi_signature"].(string))
	require.NoError(t, err)
	raw, err := snappy.Decode(nil, blob)
	require.NoError(t, err)
	rng := rand.New(rand.NewSource(23))
	for len(raw) < 96*1024 {
		raw = append(raw, " \t\r\n"[rng.Intn(4)])
	}
	require.Greater(t, len(snappy.Encode(nil, raw)), 47_250)
	projectSignature(t, parts, raw)
	require.Equal(t, "deflate", parts["compression"])
	compressed := parts["multi_signature"].([]byte)
	t.Logf("expanded %d, Snappy %d, DEFLATE %d", len(raw), len(snappy.Encode(nil, raw)), len(compressed))
	a := newApp(t)
	id := a.create(t, a.store(t, "v2"), s.anchor.Epoch, s.initial, unhex(t, s.anchor.ProtocolParametersHash))
	before := a.client(t, id)
	for _, invalid := range [][]byte{compressed[:len(compressed)-1], append(bytes.Clone(compressed), 0), deflate(t, append(raw, ' ')), deflate(t, []byte("invalid"))} {
		parts["multi_signature"] = invalid
		require.Error(t, a.update(id, certMsg(t, encode(t, parts))))
		require.Equal(t, before, a.client(t, id))
	}
	parts["multi_signature"] = compressed
	parts["compression"] = "unknown"
	require.Error(t, a.update(id, certMsg(t, encode(t, parts))))
	parts["compression"] = "deflate"
	require.NoError(t, a.update(id, certMsg(t, encode(t, parts))))
	require.Less(t, a.stats.QueryBytes, 65536)
}

// Each row starts a fresh keeper client with the actual stake table.
// The next signing key and parameters must come from the preceding verified
// certificate. Only the start of a contiguous range needs a trusted test key.
func TestMainnetHistory(t *testing.T) {
	dir := os.Getenv("MITHRIL_HISTORY")
	if dir == "" {
		t.Skip("run the historical replay separately")
	}
	const first, modern, last = 533, 538, 676
	out, err := os.Create(filepath.Join(dir, "verified.csv"))
	require.NoError(t, err)
	defer out.Close()
	w := csv.NewWriter(out)
	require.NoError(t, w.Write([]string{"distribution", "certificate", "certificate_hash", "result", "pools", "signature_bytes", "snappy_bytes", "deflate_bytes", "query_bytes", "bootstrap_gas"}))
	a := newApp(t)
	code := a.store(t, "v2")
	point := loadBlocks(t).start
	var anchor mithril.Anchor
	for n := first; n <= last; n++ {
		raw := read(t, filepath.Join(dir, fmt.Sprintf("cert-%d.json", n)))
		var cert struct {
			Hash      string
			Epoch     uint64
			Signature string `json:"multi_signature"`
		}
		require.NoError(t, json.Unmarshal(raw, &cert))
		require.Equal(t, uint64(n+1), cert.Epoch)
		var dist struct {
			Epoch           int
			CertificateHash string            `json:"certificate_hash"`
			Stakes          map[string]uint64 `json:"stake_distribution"`
		}
		require.NoError(t, json.Unmarshal(read(t, filepath.Join(dir, fmt.Sprintf("stake-%d.json", n))), &dist))
		require.Equal(t, n, dist.Epoch)
		require.Equal(t, cert.Hash, dist.CertificateHash)
		projected, key, parameters := project(t, raw)
		if n == modern {
			// Pin the test anchor independently of subsequent downloads.
			require.Equal(t, "f120c49cb2dfefedba72872d776151a3c54c90b8bafb2e1491ca24d96a68c829", fmt.Sprintf("%x", sha256.Sum256(raw)))
		}
		if n <= modern {
			anchor = mithril.Anchor{Epoch: cert.Epoch, AggregateVerificationKey: key, ProtocolParametersHash: parameters}
		}
		next, signed, nativeErr := mithril.VerifyCertificate(anchor, raw)
		var builder mithril.StakeRootBuilder
		pools := distributionPools(t, dist.Stakes)
		for _, p := range pools {
			name, err := bech32.ConvertAndEncode("pool", p[0].([]byte))
			require.NoError(t, err)
			require.NoError(t, builder.Append(name, p[1].(uint64)))
		}
		root, err := builder.Root()
		require.NoError(t, err)

		init := checkpointState(point, cert.Epoch+1, pools)
		init["anchor"], init["certificate"] = anchorState(anchor), projected
		ctx, commit := a.trial()
		id, err := a.createClient(t, ctx, code, point.Height, encode(t, init), point.Hash)
		result := "verified"
		if n < modern {
			// Legacy certificates lack both the signed current epoch and
			// next parameters. Never use them to authenticate their successor.
			require.ErrorContains(t, nativeErr, "current_epoch")
			require.ErrorContains(t, err, "missing field")
			require.Zero(t, a.stats.Queries)
			result = "legacy-rejected"
		} else {
			require.NoError(t, nativeErr, "distribution %d", n)
			require.Equal(t, uint64(n), signed.Epoch)
			require.Equal(t, signed.MerkleRoot, root)
			require.NoError(t, err, "distribution %d", n)
			require.Equal(t, 1, a.stats.Queries)
			commit()
			var client struct{ Anchor json.RawMessage }
			require.NoError(t, json.Unmarshal(a.client(t, id).Data, &client))
			require.JSONEq(t, string(encode(t, anchorState(next))), string(client.Anchor))
		}
		signature, err := hex.DecodeString(cert.Signature)
		require.NoError(t, err)
		values := []any{n, cert.Epoch, cert.Hash, result, len(pools), len(signature), len(snappy.Encode(nil, signature)), len(deflate(t, signature)), a.stats.QueryBytes, ctx.GasMeter().GasConsumed()}
		row := make([]string, len(values))
		for i, v := range values {
			row[i] = fmt.Sprint(v)
		}
		require.NoError(t, w.Write(row))
		w.Flush()
		require.NoError(t, w.Error())
		anchor = next
	}
}
