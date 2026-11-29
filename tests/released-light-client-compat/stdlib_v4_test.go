package releasedcompat

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	probabilisticcore "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
)

func TestStdlibV4DeployedHostStateDatum(t *testing.T) {
	for _, name := range []string{"stdlib-v4-host-state.json", "stdlib-v4-preview-host-state.json"} {
		t.Run(name, func(t *testing.T) {
			// Captured from upgraded contracts on Yano and Cardano Preview.
			// Expected roots were decoded independently by Lucid or Yaci.
			encoded, err := os.ReadFile("../ibc-state-commitment/" + name)
			if err != nil {
				t.Fatal(err)
			}
			var fixture struct {
				DatumCBOR    string `json:"datum_cbor"`
				NFTPolicyID  string `json:"nft_policy_id"`
				IBCStateRoot string `json:"ibc_state_root"`
			}
			if err := json.Unmarshal(encoded, &fixture); err != nil {
				t.Fatal(err)
			}
			decode := func(value string) []byte {
				t.Helper()
				decoded, err := hex.DecodeString(value)
				if err != nil {
					t.Fatal(err)
				}
				return decoded
			}
			got, err := probabilisticcore.ExtractIbcStateRootFromHostStateDatum(decode(fixture.DatumCBOR), decode(fixture.NFTPolicyID))
			if err != nil {
				t.Fatalf("decode the deployed stdlib v4 HostState datum: %v", err)
			}
			if !bytes.Equal(got, decode(fixture.IBCStateRoot)) {
				t.Fatalf("Go and fixture decoded different roots: got %x want %s", got, fixture.IBCStateRoot)
			}
		})
	}
}
