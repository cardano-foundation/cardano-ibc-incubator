import type { NextApiRequest, NextApiResponse } from 'next';
import { transferBuilderRuntime } from '@/services/transferRuntime';
import { validateRegistrationTrace } from '@cardano-ibc/tx-builder-runtime';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  const { fullDenom, signer } = req.body ?? {};
  if (
    typeof fullDenom !== 'string' ||
    (signer !== undefined && (typeof signer !== 'string' || !signer))
  ) {
    return res.status(400).json({ message: 'Invalid registration request.' });
  }
  try {
    validateRegistrationTrace(fullDenom);
  } catch {
    return res.status(400).json({
      message: 'Invalid voucher trace. Check the channel and denomination.',
    });
  }
  try {
    if (!signer) {
      return res.status(200).json({
        registered: await transferBuilderRuntime.isVoucherRegistered(fullDenom),
      });
    }
    return res
      .status(200)
      .json(
        await transferBuilderRuntime.buildVoucherRegistration(
          fullDenom,
          signer,
        ),
      );
  } catch {
    return res.status(502).json({
      message: signer
        ? 'Could not build the registration. Check your ADA balance, collateral and network, then retry.'
        : 'Could not verify registration on Cardano. Try again.',
    });
  }
}
