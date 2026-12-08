// prepare-client encodes operator-trusted initial state for bounded creation.
// Gateway invokes it over standard input and output. It creates no files. The
// initial stake table must be the distribution Mithril certified, so it reads
// the bootstrap certificate from the Mithril aggregator in the request.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	"cosmossdk.io/store/dbadapter"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
	lc "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-v10"
	dbm "github.com/cosmos/cosmos-db"
)

// This bounds the serialized checkpoint Gateway sends over stdin.
const maxPreparationInputBytes = 64 << 20

type preparation struct {
	MithrilGasLimit   *uint64  `json:"mithril_gas_limit,string,omitempty"`
	Client            []byte   `json:"client_state"`
	Consensus         []byte   `json:"consensus_state"`
	MithrilAggregator string   `json:"mithril_aggregator,omitempty"`
	Imports           [][]byte `json:"imports,omitempty"`
}

func readPreparation(input io.Reader, request *preparation) error {
	limited := &io.LimitedReader{R: input, N: maxPreparationInputBytes + 1}
	err := json.NewDecoder(limited).Decode(request)
	if err == nil {
		// Count bytes after the JSON value, including trailing whitespace.
		_, err = io.Copy(io.Discard, limited)
	}
	if limited.N == 0 {
		return fmt.Errorf("checkpoint preparation input exceeds %d bytes", maxPreparationInputBytes)
	}
	return err
}

func prepare(input io.Reader, output io.Writer) error {
	var request preparation
	if err := readPreparation(input, &request); err != nil {
		return err
	}
	var client lc.ClientState
	var consensus lc.ConsensusState
	if err := client.Unmarshal(request.Client); err != nil {
		return err
	}
	if err := consensus.Unmarshal(request.Consensus); err != nil {
		return err
	}
	if request.MithrilAggregator == "" {
		return fmt.Errorf("client preparation requires a Mithril aggregator")
	}
	limit := crypto.VerificationGasLimit
	if request.MithrilGasLimit != nil {
		limit = *request.MithrilGasLimit
		if limit == 0 {
			return fmt.Errorf("mithril_gas_limit must be positive")
		}
	}
	prepared, initial, steps, err := lc.PrepareBootstrap(dbadapter.Store{DB: dbm.NewMemDB()}, &client, &consensus, request.MithrilAggregator, limit)
	if err != nil {
		return err
	}
	response := preparation{}
	if response.Client, err = prepared.Marshal(); err != nil {
		return err
	}
	if response.Consensus, err = initial.Marshal(); err != nil {
		return err
	}
	for _, step := range steps {
		raw, err := step.Marshal()
		if err != nil {
			return err
		}
		response.Imports = append(response.Imports, raw)
	}
	return json.NewEncoder(output).Encode(response)
}

func main() {
	if err := prepare(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
