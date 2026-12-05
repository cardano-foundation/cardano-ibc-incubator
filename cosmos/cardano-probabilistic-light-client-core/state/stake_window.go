package state

import (
	"encoding/binary"
)

func stakeWindowKey(cs *ClientState, epoch uint64) []byte {
	return binary.BigEndian.AppendUint64(binary.BigEndian.AppendUint64(append([]byte("snapshots/v2/stakeWindows/"), cs.StorageNamespace...), cs.VerificationGeneration), epoch)
}
