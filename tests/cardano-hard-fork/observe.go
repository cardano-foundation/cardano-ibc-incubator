// Command observe reads the short, isolated rehearsal chain through a specified
// tip. It checks the production IBC decoding path separately from ChainSync so
// that an unsupported block can still be captured and replayed.
package main

import (
	"context"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"time"

	ouroboros "github.com/blinklabs-io/gouroboros"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/protocol/chainsync"
	"github.com/blinklabs-io/gouroboros/protocol/common"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"golang.org/x/crypto/blake2b"
)

type observation struct {
	Era          string   `json:"era"`
	Advertised   string   `json:"advertised"`
	Height       uint64   `json:"height"`
	Slot         uint64   `json:"slot"`
	Hash         string   `json:"hash"`
	Parent       string   `json:"parent"`
	Block        string   `json:"cbor"`
	Transactions []string `json:"transactions,omitempty"`
	Failure      string   `json:"ibc_error,omitempty"`
}

// The local testnet has one producer. Use its public keys and the node's
// epoch nonces as controls for the production Praos verifier. This does not
// derive stake or randomness from a trusted Cosmos checkpoint.
type praosContext struct {
	Pool              string            `json:"pool"`
	VRF               string            `json:"vrf"`
	SlotsPerKESPeriod uint64            `json:"slots_per_kes_period"`
	MaxKESEvolutions  uint64            `json:"max_kes_evolutions"`
	EpochLength       uint64            `json:"epoch_length"`
	Nonces            map[uint64]string `json:"nonces"`
}

func (p *praosContext) verify(header *ledger.BabbageBlockHeader) error {
	vrf := blake2b.Sum256(header.Body.VrfKey)
	if header.IssuerVkey().Hash().String() != p.Pool || hex.EncodeToString(vrf[:]) != p.VRF {
		return fmt.Errorf("header does not belong to the testnet producer")
	}
	epoch := header.SlotNumber() / p.EpochLength
	nonce, err := hex.DecodeString(p.Nonces[epoch])
	if err != nil || len(nonce) != 32 {
		return fmt.Errorf("missing nonce for epoch %d", epoch)
	}
	valid, _, err := core.VerifyNativeHeader(header, nonce, p.SlotsPerKESPeriod, p.MaxKESEvolutions, core.PraosLeaderEligibilityParameters{
		StakeNumerator: 1, StakeDenominator: 1, ActiveSlotNumerator: 1, ActiveSlotDenominator: 2,
	})
	if err != nil {
		return fmt.Errorf("verify Praos header: %w", err)
	}
	if !valid {
		return fmt.Errorf("invalid Praos header")
	}
	return nil
}

func (item *observation) checkBlock(raw []byte, expected ledger.Block, praos *praosContext) error {
	header := expected.Header()
	wire, err := core.EncodeBlockOpening(raw)
	if err != nil {
		return fmt.Errorf("encode opening: %w", err)
	}
	env, err := core.DecodeOpeningEnvelope(wire)
	if err != nil {
		return fmt.Errorf("decode opening: %w", err)
	}
	if env.Header().Hash() != header.Hash() {
		return fmt.Errorf("header hash mismatch")
	}
	if praos != nil {
		if err := praos.verify(env.Header()); err != nil {
			return err
		}
	}
	version := env.Header().Body.ProtoVersion
	item.Advertised = fmt.Sprintf("%d.%d", version.Major, version.Minor)
	opened, err := env.DecodeBody()
	if err != nil {
		return fmt.Errorf("opening body: %w", err)
	}
	if opened.Hash() != expected.Hash() || opened.BlockNumber() != expected.BlockNumber() {
		return fmt.Errorf("opening header does not match ChainSync")
	}
	block, err := core.DecodeLedgerBlock(raw)
	if err != nil {
		return fmt.Errorf("decode ledger block: %w", err)
	}
	if block.Hash() != header.Hash() || block.Era().Id != header.Era().Id {
		return fmt.Errorf("ledger block does not match ChainSync")
	}
	actual, want := opened.Transactions(), expected.Transactions()
	if len(actual) != len(want) {
		return fmt.Errorf("transaction count does not match ChainSync")
	}
	for i, tx := range actual {
		if tx.Hash() != want[i].Hash() || tx.IsValid() != want[i].IsValid() {
			return fmt.Errorf("transaction %d does not match ChainSync", i)
		}
		if _, err := core.ExtractTransactionBodyCbor(tx); err != nil {
			return fmt.Errorf("extract transaction %d: %w", i, err)
		}
	}
	certs, err := core.AuthenticatedPoolCertificates(block)
	if err != nil {
		return fmt.Errorf("pool certificates: %w", err)
	}
	if !reflect.DeepEqual(certs, opened.PoolCertificates()) {
		return fmt.Errorf("opening pool certificates do not match the ledger block")
	}
	return nil
}

// Decode using the era supplied by ChainSync as a control. This checks
// the ledger body hash independently of the IBC code under test.
func inspect(typ uint, raw []byte, praos *praosContext) (observation, error) {
	block, err := ledger.NewBlockFromCbor(typ, raw)
	if err != nil {
		return observation{}, fmt.Errorf("ledger block type %d: %w", typ, err)
	}
	item := observation{
		Era: block.Era().Name, Height: block.BlockNumber(), Slot: block.SlotNumber(),
		Hash: block.Hash().String(), Parent: block.PrevHash().String(), Block: hex.EncodeToString(raw),
	}
	for _, tx := range block.Transactions() {
		item.Transactions = append(item.Transactions, tx.Hash().String())
	}
	if err := item.checkBlock(raw, block, praos); err != nil {
		item.Failure = err.Error()
	}
	return item, nil
}

func observe(socket, target, contextPath string) error {
	params, err := os.ReadFile(contextPath)
	if err != nil {
		return err
	}
	var praos praosContext
	if err := json.Unmarshal(params, &praos); err != nil {
		return err
	}
	if praos.EpochLength == 0 {
		return fmt.Errorf("testnet epoch length must be positive")
	}
	done := make(chan error, 1)
	finished := false
	finish := func(err error) error {
		if !finished {
			finished = true
			done <- err
		}
		return chainsync.ErrStopSyncProcess
	}
	out := json.NewEncoder(os.Stdout)
	started := false
	cfg := chainsync.NewConfig(
		chainsync.WithRollBackwardFunc(func(_ chainsync.CallbackContext, p common.Point, _ chainsync.Tip) error {
			if started || len(p.Hash) != 0 {
				return finish(fmt.Errorf("unexpected rollback to slot %d", p.Slot))
			}
			return nil
		}),
		chainsync.WithRollForwardRawFunc(func(_ chainsync.CallbackContext, typ uint, raw []byte, _ chainsync.Tip) error {
			// ChainSync can deliver a queued block while the connection
			// closes. The capture ends at the exact tip requested by the runner.
			if finished {
				return chainsync.ErrStopSyncProcess
			}
			started = true
			item, err := inspect(typ, raw, &praos)
			if err != nil {
				return finish(err)
			}
			if err := out.Encode(item); err != nil {
				return finish(err)
			}
			if item.Hash == target {
				return finish(nil)
			}
			return nil
		}),
	)
	conn, err := ouroboros.New(ouroboros.WithNetworkMagic(42), ouroboros.WithChainSyncConfig(cfg))
	if err != nil {
		return err
	}
	if err := conn.Dial("unix", socket); err != nil {
		return err
	}
	defer conn.Close(context.Background())
	if err := conn.ChainSync().Client.Sync([]common.Point{common.NewPointOrigin()}); err != nil {
		return err
	}
	select {
	case err := <-done:
		return err
	case err := <-conn.ErrorChan():
		return fmt.Errorf("ChainSync ended before target tip: %v", err)
	case <-time.After(30 * time.Second):
		return fmt.Errorf("timeout waiting for target tip")
	}
}

//go:embed boundary.hex
var boundary string

func replay() error {
	pair := strings.Fields(boundary)
	if len(pair) != 2 {
		return fmt.Errorf("expected two adjacent blocks")
	}
	var first observation
	for index, typ := range []uint{ledger.BlockTypeConway, ledger.BlockTypeDijkstra} {
		raw, err := hex.DecodeString(pair[index])
		if err != nil {
			return err
		}
		item, err := inspect(typ, raw, nil)
		if err != nil {
			return err
		}
		if index == 0 {
			first = item
		} else if item.Parent != first.Hash || item.Height != first.Height+1 || item.Slot <= first.Slot {
			return fmt.Errorf("fixture blocks are not consecutive")
		}
		fmt.Printf("%s block %d %s\n", item.Era, item.Height, item.Hash)
		if item.Failure != "" {
			return fmt.Errorf("IBC rejected %s block %d: %s", item.Era, item.Height, item.Failure)
		}
	}
	return nil
}

func main() {
	var err error
	switch {
	case len(os.Args) == 2 && os.Args[1] == "-replay":
		err = replay()
	case len(os.Args) == 4:
		err = observe(os.Args[1], os.Args[2], os.Args[3])
	default:
		fmt.Fprintln(os.Stderr, "usage: observe -replay | SOCKET TIP_HASH PRAOS_JSON")
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
