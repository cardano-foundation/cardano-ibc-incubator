package state

import (
	"time"

	errorsmod "cosmossdk.io/errors"
)

func (ProbabilisticHeader) ClientType() string {
	return ModuleName
}

func (h ProbabilisticHeader) GetHeight() *Height {
	if h.ObservationChunk != nil {
		return NewHeight(0, h.ObservationChunk.AnchorHeight)
	}
	if h.AnchorBlock == nil || h.AnchorBlock.Height == nil {
		return ZeroHeight()
	}
	return NewHeight(0, h.AnchorBlock.Height.RevisionHeight)
}

func (h ProbabilisticHeader) GetTimestamp() uint64 {
	if h.AnchorBlock == nil {
		return 0
	}
	return h.AnchorBlock.Timestamp
}

func (h ProbabilisticHeader) GetTime() time.Time {
	return time.Unix(int64(h.GetTimestamp()/uint64(time.Second)), int64(h.GetTimestamp()%uint64(time.Second)))
}

func (h ProbabilisticHeader) ValidateBasic() error {
	if h.ObservationChunk == nil {
		return errorsmod.Wrap(ErrInvalidHeader, "client updates require bounded observation operations")
	}
	return h.validateObservationChunk()
}

// bodyWitness returns the selected body bytes after validation.
func (b *ProbabilisticBlock) bodyWitness() []byte {
	if len(b.OpeningCbor) > 0 {
		return b.OpeningCbor
	}
	return b.BlockCbor
}

func validateProbabilisticBlockWitness(block *ProbabilisticBlock, label string, requireBody bool) error {
	if block == nil {
		return errorsmod.Wrapf(ErrInvalidAcceptedBlock, "%s block is missing", label)
	}
	if len(block.BlockCbor) > MaxBlockCBORBytes || len(block.OpeningCbor) > MaxBlockCBORBytes || len(block.HeaderCbor) > MaxHeaderCBORBytes {
		return errorsmod.Wrapf(ErrInvalidAcceptedBlock, "%s witness exceeds the challenge capacity bound", label)
	}
	body := len(block.bodyWitness()) > 0
	header := len(block.HeaderCbor) > 0
	if (body && header) || (len(block.OpeningCbor) > 0 && len(block.BlockCbor) > 0) {
		return errorsmod.Wrapf(ErrInvalidAcceptedBlock, "%s block cannot contain both witness representations", label)
	}
	if requireBody && !body {
		return errorsmod.Wrapf(ErrInvalidAcceptedBlock, "%s block requires full block_cbor or opening_cbor", label)
	}
	if !body && !header {
		return errorsmod.Wrapf(ErrInvalidAcceptedBlock, "%s block must contain block_cbor or header_cbor or opening_cbor", label)
	}
	return nil
}
