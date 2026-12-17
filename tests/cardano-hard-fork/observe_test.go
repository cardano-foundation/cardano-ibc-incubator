package main

import (
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

// Check the captured commitments without calling the production IBC decoder.
// The Conway witness can open individual components. The Dijkstra header
// commits directly to the serialized body, including its array prefix.
func TestBoundaryCommitments(t *testing.T) {
	pair := strings.Fields(boundary)
	if len(pair) != 2 {
		t.Fatal("expected a Conway and a Dijkstra block")
	}
	var previous ledger.Block
	for index, typ := range []uint{ledger.BlockTypeConway, ledger.BlockTypeDijkstra} {
		raw, err := hex.DecodeString(pair[index])
		if err != nil {
			t.Fatal(err)
		}
		block, err := ledger.NewBlockFromCbor(typ, raw)
		if err != nil {
			t.Fatal(err)
		}
		var fields []cbor.RawMessage
		if _, err := cbor.Decode(raw, &fields); err != nil {
			t.Fatal(err)
		}
		// The same producer advertised version 12 even though the ledger changed
		// from 11 to 12. Keep that ambiguity in this regression fixture.
		var header ledger.BabbageBlockHeader
		if _, err := cbor.Decode(block.Header().Cbor(), &header); err != nil {
			t.Fatal(err)
		}
		if header.Body.ProtoVersion.Major != 12 {
			t.Fatalf("%s fixture lost the shared protocol major version", block.Era().Name)
		}
		var preimage []byte
		if index == 0 {
			if len(fields) != 5 {
				t.Fatalf("Conway has %d fields", len(fields))
			}
			for _, component := range fields[1:] {
				digest := blake2b.Sum256(component)
				preimage = append(preimage, digest[:]...)
			}
		} else {
			if len(fields) != 2 {
				t.Fatalf("Dijkstra has %d fields", len(fields))
			}
			if block.PrevHash() != previous.Hash() || block.BlockNumber() != previous.BlockNumber()+1 {
				t.Fatal("Dijkstra block does not follow the captured Conway block")
			}
			preimage = fields[1]
		}
		if blake2b.Sum256(preimage) != block.BlockBodyHash() {
			t.Fatalf("%s body digest does not match the header", block.Era().Name)
		}
		previous = block
	}
}

func TestBoundaryOpenings(t *testing.T) {
	pair := strings.Fields(boundary)
	if len(pair) != 2 {
		t.Fatal("expected two adjacent blocks")
	}
	for i, typ := range []uint{ledger.BlockTypeConway, ledger.BlockTypeDijkstra} {
		raw, err := hex.DecodeString(pair[i])
		if err != nil {
			t.Fatal(err)
		}
		item, err := inspect(typ, raw, nil)
		if err != nil {
			t.Fatal(err)
		}
		// The default binary must stop at the first unsupported commitment.
		if typ == ledger.BlockTypeDijkstra {
			if !strings.HasPrefix(item.Failure, "encode opening: ") {
				t.Fatalf("expected opening construction to fail on Dijkstra, got %q", item.Failure)
			}
			wire := append([]byte{0x83, 2}, raw[1:]...)
			if _, err := core.DecodeOpeningEnvelope(wire); err == nil {
				t.Fatal("default client accepted the proposed Dijkstra opening")
			}
		} else if item.Failure != "" {
			t.Fatalf("unexpected result for %s block %d: %q", item.Era, item.Height, item.Failure)
		}
	}
}

//go:embed evidence/node-upgrade.json
var nodeUpgrade []byte

func TestNodeUpgradeSignedBoundary(t *testing.T) {
	type ledgerState struct {
		Era      string `json:"era"`
		Epoch    uint64 `json:"epoch"`
		Protocol struct {
			Major, Minor uint64
		} `json:"protocol_version"`
	}
	var report struct {
		Before   ledgerState   `json:"ledger_before"`
		After    ledgerState   `json:"ledger_after"`
		Praos    praosContext  `json:"praos"`
		Boundary []observation `json:"boundary"`
	}
	require.NoError(t, json.Unmarshal(nodeUpgrade, &report))
	require.Equal(t, report.Before, report.After)
	require.Equal(t, "Conway", report.Before.Era)
	require.Equal(t, uint64(11), report.Before.Protocol.Major)
	require.Positive(t, report.Praos.EpochLength)
	require.Len(t, report.Boundary, 2)
	for i, version := range []string{"11.1", "11.3"} {
		record := report.Boundary[i]
		raw, err := hex.DecodeString(record.Block)
		require.NoError(t, err)
		// Read the version from the signed header. The recorded version
		// alone cannot establish that the binary swap changed it.
		item, err := inspect(ledger.BlockTypeConway, raw, &report.Praos)
		require.NoError(t, err)
		require.Empty(t, item.Failure)
		require.Equal(t, version, item.Advertised)
		require.Equal(t, report.Before.Epoch, item.Slot/report.Praos.EpochLength)
		require.Equal(t, record, item)
	}
	old, next := report.Boundary[0], report.Boundary[1]
	require.Equal(t, old.Hash, next.Parent)
	require.Equal(t, old.Height+1, next.Height)
	require.Less(t, old.Slot, next.Slot)
}
