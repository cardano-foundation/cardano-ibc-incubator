package state

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"strconv"

	errorsmod "cosmossdk.io/errors"
	storetypes "cosmossdk.io/store/types"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/crypto"
)

// Every stake table must match a Mithril-certified distribution before use.
const (
	MaxMithrilCertificates     = 8
	MaxMithrilCertificateBytes = 512 * 1024
)

var (
	mithrilStakeRootPrefix  = []byte("mithrilStakeRoot/")
	acceptedStakeRootPrefix = []byte("acceptedStakeRoot/")
)

// Certified roots belong to the verification generation whose Mithril state
// verified them. Recovery starts a generation with the substitute's state.
func mithrilStakeRootKey(generation, epoch uint64) []byte {
	key := binary.BigEndian.AppendUint64(bytes.Clone(mithrilStakeRootPrefix), generation)
	return binary.BigEndian.AppendUint64(key, epoch)
}

// An accepted root is the Mithril root of a table a generation accepted under
// the response window, before Mithril certified its epoch. A late certificate
// is checked against it, so it is kept apart from the activated table, which
// retention cleanup deletes. It lives until a certificate for its epoch is
// applied, or with its generation if Mithril never certifies that epoch.
// Existing records block proof use until a matching certificate clears them.
func acceptedStakeRootKey(generation, epoch uint64) []byte {
	key := binary.BigEndian.AppendUint64(bytes.Clone(acceptedStakeRootPrefix), generation)
	return binary.BigEndian.AppendUint64(key, epoch)
}

// certifiedStakeRoot is a root a recovery carries into its new generation.
type certifiedStakeRoot struct {
	Epoch uint64
	Root  string
}

// maxRecoveredMithrilRoots bounds the certified roots a recovery carries.
// Mithril certifies stake at most two epochs ahead of a current checkpoint.
const maxRecoveredMithrilRoots = 8

// maxRecoveredAcceptedRoots bounds the accepted roots a recovery carries: one
// for each epoch the substitute's anchor trails its checkpoint.
const maxRecoveredAcceptedRoots = 64

func (cs *ClientState) mithrilAnchor() (mithril.Anchor, bool) {
	if cs.MithrilEpoch == 0 && cs.MithrilAggregateVerificationKey == "" && cs.MithrilProtocolParametersHash == "" {
		return mithril.Anchor{}, false
	}
	return mithril.Anchor{
		Epoch:                    cs.MithrilEpoch,
		AggregateVerificationKey: cs.MithrilAggregateVerificationKey,
		ProtocolParametersHash:   cs.MithrilProtocolParametersHash,
	}, true
}

func (cs *ClientState) validateMithrilAnchor() error {
	anchor, ok := cs.mithrilAnchor()
	if !ok {
		return nil
	}
	if err := mithril.ValidateAnchor(anchor); err != nil {
		return errorsmod.Wrap(ErrIBCInvalidClient, err.Error())
	}
	return nil
}

// ValidateBasic bounds a certificate message before any verification work.
func (m *MithrilStakeCertificates) ValidateBasic() error {
	if m == nil || len(m.Certificates) == 0 || len(m.Certificates) > MaxMithrilCertificates {
		return errorsmod.Wrapf(ErrInvalidHeader, "Mithril stake update must carry 1 to %d certificates", MaxMithrilCertificates)
	}
	total := 0
	for index, certificate := range m.Certificates {
		if len(certificate) > MaxMithrilCertificateBytes {
			return errorsmod.Wrapf(ErrInvalidHeader, "Mithril certificate %d exceeds %d bytes", index, MaxMithrilCertificateBytes)
		}
		total += len(certificate)
	}
	// The message must fit the transport budget of a bounded operation.
	if total > MaxOperationSignedBytes-BoundedMessageEnvelopeBytes {
		return errorsmod.Wrap(ErrInvalidHeader, "Mithril certificates exceed the transport budget")
	}
	return nil
}

func (cs *ClientState) verifyMithrilStakeCertificates(ctx Context, msg *MithrilStakeCertificates) error {
	if err := msg.ValidateBasic(); err != nil {
		return err
	}
	// The bootstrap's own certificate moves the anchor to its epoch.
	if cs.BootstrapPending {
		return errorsmod.Wrap(ErrInvalidHeader, "trusted bootstrap import has not completed")
	}
	_, _, err := cs.extendMithrilAnchor(ctx, msg)
	return err
}

// extendMithrilAnchor verifies certificates that extend the client's anchor.
// Each must certify a stake distribution, so the anchor cannot pass an epoch
// without recording the stake that elects the next epoch's leaders.
func (cs *ClientState) extendMithrilAnchor(ctx Context, msg *MithrilStakeCertificates) (mithril.Anchor, []mithril.StakeDistribution, error) {
	anchor, ok := cs.mithrilAnchor()
	if !ok {
		return mithril.Anchor{}, nil, errorsmod.Wrap(ErrIBCInvalidClient, "client has no Mithril anchor")
	}
	if err := msg.ValidateBasic(); err != nil {
		return mithril.Anchor{}, nil, err
	}
	var next mithril.Anchor
	var distributions []mithril.StakeDistribution
	var err error
	if ctx.MithrilVerification != nil {
		next, distributions, err = ctx.MithrilVerification.Verify(anchor, msg.Certificates)
	} else {
		next, distributions, err = mithril.VerifyCertificatesWithMeter(anchor, msg.Certificates, crypto.NewMeter(ctx.MithrilGasConsumer()))
	}
	if err != nil {
		return mithril.Anchor{}, nil, errorsmod.Wrap(ErrInvalidHeader, err.Error())
	}
	if len(distributions) != len(msg.Certificates) {
		return mithril.Anchor{}, nil, errorsmod.Wrap(ErrInvalidHeader, "every Mithril certificate must certify a Cardano stake distribution")
	}
	return next, distributions, nil
}

func (cs *ClientState) applyMithrilStakeCertificates(ctx Context, cdc StateCodec, clientStore storetypes.KVStore, msg *MithrilStakeCertificates) []HeightValue {
	// ReCheckTx omits VerifyClientMessage, so verification repeats here.
	next, distributions, err := cs.extendMithrilAnchor(ctx, msg)
	if err != nil {
		panic(err)
	}
	for _, distribution := range distributions {
		accepted := clientStore.Get(acceptedStakeRootKey(cs.VerificationGeneration, distribution.LeaderEpoch()))
		if accepted != nil && string(accepted) != distribution.MerkleRoot {
			// The admission decorator calls UpdateState without checking for
			// misbehaviour. Keep contradictory certificates admissible without
			// changing state. The keeper's committed path performs the freeze.
			return nil
		}
	}
	for _, distribution := range distributions {
		clientStore.Set(mithrilStakeRootKey(cs.VerificationGeneration, distribution.LeaderEpoch()), []byte(distribution.MerkleRoot))
		// CheckForMisbehaviour found any accepted table for this epoch equal
		// to the certified one, which now supersedes it.
		clientStore.Delete(acceptedStakeRootKey(cs.VerificationGeneration, distribution.LeaderEpoch()))
		ctx.emitEvent("mithril_stake_certified",
			newEventAttribute("leader_epoch", strconv.FormatUint(distribution.LeaderEpoch(), 10)),
			newEventAttribute("merkle_root", distribution.MerkleRoot),
		)
	}
	cs.MithrilEpoch = next.Epoch
	cs.MithrilAggregateVerificationKey = next.AggregateVerificationKey
	cs.MithrilProtocolParametersHash = next.ProtocolParametersHash
	if err := writeClientState(ctx, cdc, clientStore, cs); err != nil {
		panic(err)
	}
	return nil
}

// requireCertifiedStake rejects missing certification and mismatched tables.
func requireCertifiedStake(clientStore storetypes.KVStore, generation, epoch uint64, root string) (bool, error) {
	certified := clientStore.Get(mithrilStakeRootKey(generation, epoch))
	if len(certified) == 0 {
		return false, errorsmod.Wrapf(ErrEpochContextPending, "epoch %d is waiting for Mithril-certified stake", epoch)
	}
	if root != string(certified) {
		return false, fmt.Errorf("epoch %d stake table differs from the Mithril-certified distribution", epoch)
	}
	return true, nil
}

// Recovery adopts only certified stake. Old uncertified history must be
// certified before the substitute can authorize a replacement.
func recoveredMithrilRoots(subject *ClientState, subjectStore storetypes.KVStore, substitute *ClientState, substituteStore storetypes.KVStore, checkpointEpoch uint64) ([]certifiedStakeRoot, []certifiedStakeRoot, error) {
	anchor, ok := substitute.mithrilAnchor()
	if !ok || anchor.Epoch < checkpointEpoch || anchor.Epoch-checkpointEpoch > maxRecoveredMithrilRoots {
		return nil, nil, fmt.Errorf("substitute requires Mithril certification through its checkpoint")
	}
	if held, ok := subject.mithrilAnchor(); ok && held.Epoch == anchor.Epoch && held != anchor {
		return nil, nil, fmt.Errorf("subject and substitute hold different Mithril anchors for epoch %d", anchor.Epoch)
	}
	var roots []certifiedStakeRoot
	for epoch := checkpointEpoch; epoch <= anchor.Epoch; epoch++ {
		root := substituteStore.Get(mithrilStakeRootKey(substitute.VerificationGeneration, epoch))
		if len(root) == 0 {
			return nil, nil, fmt.Errorf("substitute lacks certified epoch %d stake", epoch)
		}
		if held := subjectStore.Get(mithrilStakeRootKey(subject.VerificationGeneration, epoch)); held != nil && !bytes.Equal(held, root) {
			return nil, nil, fmt.Errorf("subject and substitute certified different epoch %d stake distributions", epoch)
		}
		roots = append(roots, certifiedStakeRoot{Epoch: epoch, Root: string(root)})
		if epoch == anchor.Epoch {
			break
		}
	}
	return roots, nil, nil
}

// mithrilStakeConflict reports whether verified certificates certify a stake
// distribution that differs from a table the client accepted under the
// response window. That table is then proven wrong, so the certificates are
// misbehaviour. The accepted root outlives the activated table's retention.
func (cs ClientState) mithrilStakeConflict(ctx Context, clientStore storetypes.KVStore, msg *MithrilStakeCertificates) bool {
	_, distributions, err := cs.extendMithrilAnchor(ctx, msg)
	if err != nil {
		return false
	}
	for _, distribution := range distributions {
		accepted := clientStore.Get(acceptedStakeRootKey(cs.VerificationGeneration, distribution.LeaderEpoch()))
		if accepted != nil && string(accepted) != distribution.MerkleRoot {
			return true
		}
	}
	return false
}

// requireReceiptStake rejects a receipt that relies on a stake table Mithril
// has disproved, whenever the certificate arrived. Such a receipt can neither
// activate nor serve as misbehaviour evidence. If the client's own installed
// table is the disproved one, the certificate itself freezes the client.
func requireReceiptStake(clientStore storetypes.KVStore, generation uint64, receipt *verifiedObservation) error {
	if err := requireCertifiedHistory(clientStore, generation); err != nil {
		return err
	}
	if receipt.Table.Root.Rows == 0 {
		return nil
	}
	_, err := requireCertifiedStake(clientStore, generation, receipt.Table.Epoch, receipt.TableMithrilRoot)
	return err
}
