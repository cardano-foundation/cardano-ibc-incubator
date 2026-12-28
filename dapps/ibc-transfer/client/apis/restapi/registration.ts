import { dappApiPath } from '@/configs/runtime';

export type RegistrationQuote = {
  cbor: string;
  unit: string;
  lockedLovelace: string;
  feeLovelace: string;
};

export async function registration(
  fullDenom: string,
  signer?: string,
): Promise<
  { registered: true } | { registered: false; quote?: RegistrationQuote }
> {
  const response = await fetch(dappApiPath('/api/cardano/registration'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fullDenom, signer }),
  });
  const result = await response.json();
  if (!response.ok || typeof result.registered !== 'boolean') {
    throw new Error(result.message || 'Could not check registration.');
  }
  if (result.registered) return { registered: true };
  if (signer && !result.cbor)
    throw new Error('No registration transaction returned.');
  return { registered: false, quote: signer ? result : undefined };
}
