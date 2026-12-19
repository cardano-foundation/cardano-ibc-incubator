import type { NextApiRequest, NextApiResponse } from 'next';
import { IntentError } from '@cardano-ibc/tx-builder-runtime';
import { transferBuilderRuntime } from '@/services/transferRuntime';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ message: 'Method not allowed' });
  }
  const {
    channel_id: channel,
    intent_tx_hash: hash,
    signer,
    output_index: outputIndex,
  } = req.body ?? {};
  if (
    typeof channel !== 'string' ||
    !/^channel-(0|[1-9][0-9]*)$/.test(channel) ||
    typeof hash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(hash) ||
    typeof signer !== 'string' ||
    !signer.trim() ||
    (outputIndex !== undefined &&
      (!Number.isInteger(outputIndex) ||
        outputIndex < 0 ||
        outputIndex > 0xffffffff))
  ) {
    return res
      .status(400)
      .json({ message: 'Invalid intent cancellation request' });
  }
  res.setHeader('Cache-Control', 'no-store');
  try {
    const cbor = await transferBuilderRuntime.buildIntentCancellation(
      { channel, hash, outputIndex },
      signer,
    );
    return res.status(200).json({
      unsigned_tx: { value: Buffer.from(cbor).toString('base64') },
    });
  } catch (error) {
    if (error instanceof IntentError) {
      return res.status(error.status).json({ message: error.message });
    }
    return res.status(502).json({ message: 'Unable to build cancellation' });
  }
}
