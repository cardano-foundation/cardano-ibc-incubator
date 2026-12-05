import { getAddressDetails } from '@lucid-evolution/lucid';

/** Wallet lookups accept concrete Cardano addresses or 28-byte credential hashes. */
export function normalizeWalletLookup(value: unknown): string {
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (/^[0-9a-f]{56}$/i.test(normalized)) {
      return normalized.toLowerCase();
    }
    // Reject Kupo query syntax before attempting address decoding.
    if (normalized.length <= 200 && /^[a-zA-Z0-9_]+$/.test(normalized)) {
      try {
        return getAddressDetails(normalized).address.bech32;
      } catch {
        // A prefix such as addr_test is not enough to establish a valid address.
      }
    }
  }
  throw new Error('Wallet lookup requires a valid Cardano address or 28-byte credential hash');
}
