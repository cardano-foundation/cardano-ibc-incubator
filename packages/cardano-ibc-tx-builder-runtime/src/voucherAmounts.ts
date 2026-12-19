// Conway encodes the net mint of each asset as a signed 64-bit integer.
export const MAX_VOUCHER_MINT = (1n << 63n) - 1n;
const MIN_VOUCHER_BURN = -(1n << 63n);

export function assertVoucherMint(amount: bigint) {
  if (amount <= 0n || amount > MAX_VOUCHER_MINT) {
    throw new RangeError(
      `Voucher mint must be between 1 and ${MAX_VOUCHER_MINT} base units`,
    );
  }
}

export function addVoucherBurn(
  mint: Record<string, bigint>,
  unit: string,
  amount: bigint,
) {
  // Each return must also fit a positive mint if its packet is refunded.
  assertVoucherMint(amount);
  const total = (mint[unit] ?? 0n) - amount;
  if (total < MIN_VOUCHER_BURN) {
    throw new RangeError(
      "Combined voucher burn exceeds the Cardano mint limit",
    );
  }
  mint[unit] = total;
}
