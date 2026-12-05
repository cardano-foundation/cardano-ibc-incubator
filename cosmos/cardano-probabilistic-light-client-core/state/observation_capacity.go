package state

import (
	"time"
)

// The production envelope is per transaction. The logical observation keeps the
// existing 128-header and 97-body window. A full honest 5,000-pool table receives
// the same budget even when the disputed proposal contained fewer rows.
// Reserve transaction admission and the SDK handler reads around verification.
// At 900,000 signed bytes the captured SDK admission charge is at most 9M.
const MaxVerificationWorkGas = MaxOperationGas - 10000000

// Canonical table batches and bounded certificate continuations keep even
// single-header block uploads below this limit. The capacity regression counts
// BEGIN, completion, activation and freeze transactions against the host window.
// This safety cap also applies to bootstrap imports. The response budget uses
// the tighter maximum number of authentic observation operations.
const MaxObservationSteps = uint32(4096)

// VerificationRetentionGracePeriod retains evidence after client trust expires.
// It never makes a stake table usable.
const VerificationRetentionGracePeriod = 6 * time.Hour
const SupportedInclusionTimePerStep = 8 * time.Second
const SupportedDetectionAndPreparationTime = 30 * time.Minute
