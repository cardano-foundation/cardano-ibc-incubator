package state

import (
	"bytes"
	"errors"
	"fmt"
	"time"

	"cosmossdk.io/store/prefix"
	storetypes "cosmossdk.io/store/types"
)

type snapshotReader interface{ Get([]byte) []byte }

func (g *snapshotGenesis) Get(key []byte) []byte {
	if i, ok := g.index[string(key)]; ok {
		return g.Objects[i].Value
	}
	return nil
}

// RestoreSnapshotGenesis checks references against the input before writing
// any rows. IBC must already have initialized its private client stores.
func RestoreSnapshotGenesis(store, ibc storetypes.KVStore, raw []byte, cdc StateCodec, now time.Time) error {
	if len(ibc.Get([]byte("nextClientSequence"))) != 8 {
		return errors.New("initialize IBC before restoring Cardano snapshot genesis")
	}
	g, err := decodeSnapshotGenesis(raw)
	if err != nil {
		return err
	}
	if err := g.checkIBCClients(ibc, cdc, now); err != nil {
		return err
	}
	g.write(store)
	return nil
}

func (g *snapshotGenesis) checkIBCClients(ibc storetypes.KVStore, cdc StateCodec, now time.Time) (err error) {
	const clients = "clients/" + ModuleName + "-"
	it := storetypes.KVStorePrefixIterator(ibc, []byte(clients))
	defer func() { err = errors.Join(err, it.Close()) }()
	checked := make(map[int]snapshotChildDepth)
	for ; it.Valid(); it.Next() {
		id, suffix, ok := bytes.Cut(it.Key()[len(clients):], []byte("/"))
		if !ok || !bytes.Equal(suffix, []byte("clientState")) {
			continue
		}
		path := clients + string(id) + "/"
		private := prefix.NewStore(ibc, []byte(path))
		if err := g.checkClient(private, cdc, now, checked); err != nil {
			return fmt.Errorf("%s-%s: %w", ModuleName, id, err)
		}
	}
	// On InitChain the IBC module has just written its client records into
	// this view. The SDK cache reports invalid even on normal exhaustion.
	if status := it.Error(); status != nil && !ambiguousIteratorEnd(status) {
		return status
	}
	return nil
}

func (g *snapshotGenesis) checkClient(private storetypes.KVStore, cdc StateCodec, now time.Time, checked map[int]snapshotChildDepth) error {
	cs, ok := GetClientState(private, cdc)
	if !ok || !bytes.Equal(private.Get([]byte("clientState")), g.Get(namespaceKey(cs.StorageNamespace))) {
		return errors.New("snapshot genesis is missing the matching client namespace")
	}
	consensus, found := GetConsensusState(private, cdc, cs.LatestHeight)
	if !found || consensus.VerificationGeneration != cs.VerificationGeneration {
		return errors.New("latest client consensus record is missing")
	}
	if cs.BootstrapPending {
		// Retirement deliberately removes the progress of an expired import.
		if !cs.IsExpired(cs.LatestCheckpointTimestamp, now) && g.Get(bootstrapProgressKey(cs)) == nil {
			return errors.New("snapshot genesis is missing pending bootstrap progress")
		}
		return nil
	}
	scope, err := verificationScope(cs)
	if err != nil {
		return err
	}
	current, err := cs.readCurrentCheckpoint(g, scope)
	if err != nil {
		return err
	}
	if err := g.checkCheckpoint(current, checked); err != nil {
		return err
	}
	return g.checkConsensus(private, cdc, scope, cs, checked)
}

func (g *snapshotGenesis) checkConsensus(private storetypes.KVStore, cdc StateCodec, scope [32]byte, cs *ClientState, checked map[int]snapshotChildDepth) (err error) {
	const prefix = "consensusStates/"
	latest := consensusStateKey(cs.LatestHeight)
	foundLatest := false
	it := storetypes.KVStorePrefixIterator(private, []byte(prefix))
	defer func() { err = errors.Join(err, it.Close()) }()
	for ; it.Valid(); it.Next() {
		if bytes.Contains(it.Key()[len(prefix):], []byte("/")) {
			continue // Processed time and height share the consensus key prefix.
		}
		consensus, err := cdc.DecodeConsensus(it.Value())
		if err != nil {
			return err
		}
		if consensus.VerificationGeneration != cs.VerificationGeneration {
			continue
		}
		if bytes.Equal(it.Key(), latest) {
			foundLatest = true
		}
		if err := consensus.ValidateBasic(); err != nil {
			return err
		}
		cp, err := loadVerificationCheckpoint(g, scope, consensus.CheckpointReference)
		if err != nil {
			return err
		}
		if !bytes.Equal(it.Key(), consensusStateKey(NewHeight(0, cp.Height))) || consensus.Timestamp != cp.Timestamp ||
			mustBlockHash(consensus.AcceptedBlockHash) != cp.BlockHash || !bytes.Equal(consensus.PacketStateReference, cp.PacketReference[:]) ||
			!bytes.Equal(consensus.IbcStateRoot, cp.HostRoot[:]) {
			return errors.New("consensus packet reference disagrees with its checkpoint")
		}
		if err := g.checkCheckpoint(cp, checked); err != nil {
			return err
		}
	}
	if status := it.Error(); status != nil && !ambiguousIteratorEnd(status) {
		return status
	}
	if !foundLatest {
		return errors.New("IBC genesis scan omitted the latest consensus state")
	}
	return nil
}

func (g *snapshotGenesis) checkCheckpoint(cp *verificationCheckpoint, checked map[int]snapshotChildDepth) error {
	packet, err := loadPacketCheckpoint(g, cp.Scope, cp.PacketReference)
	if err != nil {
		return err
	}
	if packet.Height != cp.Height || packet.HostRoot != cp.HostRoot {
		return errors.New("packet snapshot disagrees with its verification checkpoint")
	}
	for _, item := range checkpointRoots(cp, packet) {
		tree := SnapshotMap{scope: cp.Scope, kind: item.Kind}
		if err := g.checkPage(&tree, item.Root, 0, checked); err != nil {
			return err
		}
	}
	return nil
}

type snapshotChildDepth struct {
	rows  uint64
	depth int
}

func (g *snapshotGenesis) checkPage(tree *SnapshotMap, root SnapshotRoot, depth int, checked map[int]snapshotChildDepth) error {
	if root == (SnapshotRoot{}) {
		return nil
	}
	i, found := g.index[string(tree.key(root.Hash))]
	if !found {
		return errors.New("snapshot genesis is missing a referenced page")
	}
	expected := snapshotChildDepth{root.Rows, depth}
	if seen, ok := checked[i]; ok {
		if seen != expected {
			return errors.New("inconsistent snapshot page reference")
		}
		return nil
	}
	page, err := tree.readPage(g, root.Hash)
	if err != nil {
		return err
	}
	if page.Rows != root.Rows || int(page.Depth) != depth {
		return errors.New("snapshot reference count or depth disagrees with its page")
	}
	if page.Children != nil {
		for _, child := range page.Children {
			if err := g.checkPage(tree, SnapshotRoot(child), depth+1, checked); err != nil {
				return err
			}
		}
	}
	checked[i] = expected
	return nil
}
