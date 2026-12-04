import {
  persistResumableTransfer,
  type ResumableTransferRecord,
} from './resumableTransfer';
import type { SignedCardanoTransaction } from './cardanoWalletTx';

export async function submitSavedCardanoTransfer(
  record: ResumableTransferRecord,
  submit: (transaction: SignedCardanoTransaction) => Promise<string>,
  onSaved: (savedRecord: ResumableTransferRecord) => void,
): Promise<ResumableTransferRecord> {
  if (!record.cardanoSubmission)
    throw new Error('No signed transfer was saved.');
  // A pending record also covers a lost response or a page closing during submission.
  const pending: ResumableTransferRecord = {
    ...record,
    cardanoSubmission: { ...record.cardanoSubmission, status: 'pending' },
  };
  await persistResumableTransfer(pending, true);
  onSaved(pending);
  const hash = await submit({
    txHash: pending.sourceTxHash,
    signedTxCbor: pending.cardanoSubmission!.signedTxCbor,
  });
  if (hash !== pending.sourceTxHash) {
    throw new Error('Submission returned a different transaction hash.');
  }
  const submitted: ResumableTransferRecord = {
    ...pending,
    cardanoSubmission: { ...pending.cardanoSubmission!, status: 'submitted' },
  };
  await persistResumableTransfer(submitted);
  return submitted;
}
