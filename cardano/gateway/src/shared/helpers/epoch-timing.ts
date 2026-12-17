type EpochTiming = {
  firstEpochSlot: bigint;
  epochLengthSlots: bigint;
  slotLengthMs: number;
};

type EraSummary = {
  start: { slot: number; epoch: number };
  end?: { slot: number } | null;
  parameters: { epochLength: number; slotLength: { milliseconds: number } };
};

/** Derive the exact current epoch boundary from Ogmios era summaries. */
export function epochTimingAtSlot(summaries: EraSummary[], slot: bigint, expectedEpoch: number): EpochTiming {
  const matches = summaries.filter((summary) =>
    Number.isSafeInteger(summary?.start?.slot) && summary.start.slot >= 0 &&
    slot >= BigInt(summary.start.slot) &&
    (summary.end == null || (Number.isSafeInteger(summary.end.slot) && slot < BigInt(summary.end.slot)))
  );
  const era = matches[0];
  if (matches.length !== 1 || !Number.isSafeInteger(era.start.epoch) || era.start.epoch < 0 ||
    !Number.isSafeInteger(era.parameters?.epochLength) || era.parameters.epochLength <= 0 ||
    !Number.isSafeInteger(era.parameters.slotLength?.milliseconds) ||
    era.parameters.slotLength.milliseconds <= 0) {
    throw new Error('Cardano era timing is unavailable');
  }

  const eraStartSlot = BigInt(era.start.slot);
  const epochLengthSlots = BigInt(era.parameters.epochLength);
  const completedEpochs = (slot - eraStartSlot) / epochLengthSlots;
  if (!Number.isSafeInteger(expectedEpoch) || BigInt(era.start.epoch) + completedEpochs !== BigInt(expectedEpoch)) {
    throw new Error(`Cardano history epoch ${expectedEpoch} does not match Ogmios era timing`);
  }

  return {
    firstEpochSlot: eraStartSlot + completedEpochs * epochLengthSlots,
    epochLengthSlots,
    slotLengthMs: era.parameters.slotLength.milliseconds,
  };
}
