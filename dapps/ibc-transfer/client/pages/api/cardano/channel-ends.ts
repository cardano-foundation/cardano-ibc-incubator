import type { NextApiRequest, NextApiResponse } from 'next';
import { transferBuilderRuntime } from '@/services/transferRuntime';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  }
  res.setHeader('Cache-Control', 'no-store');
  try {
    const channels = await transferBuilderRuntime.channelEnds();
    return res.status(200).json({ channels });
  } catch {
    return res
      .status(502)
      .json({ message: 'Cardano channel discovery unavailable' });
  }
}
