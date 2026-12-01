import {
  persistResumableTransfer,
  readResumableTransfer,
  type ResumableTransferRecord,
} from './resumableTransfer';

// Commit recovery information before the first network side effect.
export function prepareCardanoSubmission(
  record: ResumableTransferRecord,
  signedTxCbor: string,
): ResumableTransferRecord {
  const existing = readResumableTransfer();
  if (
    existing?.submission &&
    existing.submission.status !== 'observed' &&
    existing.sourceTxHash !== record.sourceTxHash
  ) {
    throw new Error(
      'A saved transfer is still unresolved. Resume it before starting another transfer.',
    );
  }
  const attempt: ResumableTransferRecord = {
    ...record,
    submission: { signedTxCbor, status: 'unknown' },
  };
  if (!persistResumableTransfer(attempt, true).stored) {
    throw new Error(
      'Cannot save transfer recovery information. No transaction was submitted. Enable browser storage and try again.',
    );
  }
  return attempt;
}

export async function retryCardanoSubmission(
  record: ResumableTransferRecord,
  submit: (cbor: string) => Promise<string>,
): Promise<void> {
  if (!record.submission || record.submission.status === 'observed') return;
  const hash = await submit(record.submission.signedTxCbor);
  if (hash !== record.sourceTxHash) {
    throw new Error(
      'Submission returned a different transaction hash. Outcome unknown.',
    );
  }
}

export async function submitPreparedCardanoTransaction(
  txHash: string,
  signedTxCbor: string,
  beforeSubmit: ((hash: string, cbor: string) => void) | undefined,
  submit: (cbor: string) => Promise<string>,
): Promise<string> {
  beforeSubmit?.(txHash, signedTxCbor);
  const returnedHash = await submit(signedTxCbor);
  if (returnedHash !== txHash) {
    throw new Error(
      'Submission returned a different transaction hash. Outcome unknown.',
    );
  }
  return txHash;
}
