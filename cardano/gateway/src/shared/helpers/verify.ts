import { MAX_EXPECTED_TIME_PER_BLOCK } from '../../constant';

// Mirrors on-chain `math.ceil_divide_uinteger(delay_period, max_expected_time_per_block)`.
//
// Cardano stores `delay_period` in nanoseconds (IBC convention). This helper converts that
// time delay into a block delay using a conservative max-expected-time-per-block bound.
export function getBlockDelay(timeDelay: bigint): bigint {
  const expectedTimePerBlock = BigInt(MAX_EXPECTED_TIME_PER_BLOCK);
  if (timeDelay <= 0n) return 0n;
  if (expectedTimePerBlock <= 0n) return 0n;

  const quotient = timeDelay / expectedTimePerBlock;
  const remainder = timeDelay % expectedTimePerBlock;
  return remainder === 0n ? quotient : quotient + 1n;
}

export function getProcessedHeight(processedTimeNs: bigint): bigint {
  const expectedTimePerBlock = BigInt(MAX_EXPECTED_TIME_PER_BLOCK);
  if (expectedTimePerBlock <= 0n) return 0n;
  return processedTimeNs / expectedTimePerBlock;
}

// Cardano derives the proof height used for delay checks from the transaction's
// lower validity bound. Both checks must pass at the start of the selected slot.
export function earliestPacketTime(
  processedTime: bigint,
  processedHeight: bigint,
  delay: bigint,
  clock: { zeroTime: number; slotLength: number },
): bigint {
  const byTime = processedTime + delay;
  const byHeight = (processedHeight + getBlockDelay(delay)) * BigInt(MAX_EXPECTED_TIME_PER_BLOCK);
  const first = byTime > byHeight ? byTime : byHeight;
  const start = BigInt(clock.zeroTime) * 1_000_000n;
  const slot = BigInt(clock.slotLength) * 1_000_000n;
  if (first <= start) return start;
  return start + ((first - start + slot - 1n) / slot) * slot;
}

export function getHeightMapValue<T>(
  map: Map<{ revisionNumber: bigint; revisionHeight: bigint }, T>,
  height: { revisionNumber: bigint; revisionHeight: bigint },
): T | undefined {
  for (const [key, value] of map.entries()) {
    if (key.revisionNumber === height.revisionNumber && key.revisionHeight === height.revisionHeight) {
      return value;
    }
  }
  return undefined;
}
