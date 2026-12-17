export type SlotConfig = { zeroTime: number; zeroSlot: number; slotLength: number };

function natural(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Lucid has one linear clock. Check it against every populated era since its
 * anchor. A public network's Shelley anchor can be later than system start. */
export function operationalSlotConfig(systemStart: number, summaries: unknown, networkClock?: SlotConfig): SlotConfig {
  if (!natural(systemStart) || !Array.isArray(summaries) || !summaries.length) {
    throw new Error('Invalid Cardano era history or system start');
  }
  let clock = networkClock;
  let previousEnd: number | undefined;
  for (const [index, era] of summaries.entries()) {
    const slot = era?.start?.slot;
    const seconds = era?.start?.time?.seconds;
    const length = era?.parameters?.slotLength?.milliseconds;
    const end = era?.end?.slot;
    if (!natural(slot) || !natural(seconds) || !natural(length) || length === 0 ||
        (era.end != null && (!natural(end) || end < slot)) || (index > 0 && previousEnd !== slot)) {
      throw new Error('Invalid or discontinuous Cardano era summary');
    }
    previousEnd = end;
    if (slot === end || (end != null && end <= (networkClock?.zeroSlot ?? 0))) continue;
    clock ??= { zeroTime: systemStart, zeroSlot: 0, slotLength: length };
    const time = systemStart + seconds * 1000;
    if (!natural(time) || slot < clock.zeroSlot || length !== clock.slotLength ||
        time !== clock.zeroTime + (slot - clock.zeroSlot) * length) {
      throw new Error('Unsupported Cardano slot-length transition or network clock mismatch');
    }
  }
  if (!clock || !summaries.some(era => era.start.slot === clock.zeroSlot && era.end?.slot !== clock.zeroSlot)) {
    throw new Error('Missing Cardano era history at the slot clock origin');
  }
  return clock;
}

/** The era containing the tip determines the safe zone. A reported end is
 * exclusive and can be closer than the safe zone during a fork. */
export function validityWindow(
  clock: SlotConfig, currentSlot: number, ttlMs: number, summaries: unknown, backdateMs = 0,
) {
  if (!natural(clock.zeroTime) || !natural(clock.zeroSlot) || !natural(clock.slotLength) || clock.slotLength === 0 ||
      !natural(currentSlot) || currentSlot < clock.zeroSlot || !natural(ttlMs) || !ttlMs || !natural(backdateMs)) {
    throw new Error('Invalid Cardano slot configuration or validity window');
  }
  const matches = Array.isArray(summaries) ? summaries.filter(era =>
    natural(era?.start?.slot) && era.start.slot <= currentSlot &&
    (era.end == null || (natural(era.end.slot) && currentSlot < era.end.slot))) : [];
  const era = matches[0];
  if (matches.length !== 1 || era.parameters?.slotLength?.milliseconds !== clock.slotLength) {
    throw new Error('Cardano tip is outside the configured slot clock or era forecast');
  }
  const safeZone = era.parameters.safeZone;
  const end = era.end?.slot;
  if ((!natural(safeZone) || safeZone < 2) && !(safeZone === null && end != null)) {
    throw new Error('Ogmios returned no usable forecast safe zone');
  }
  const slots = Math.min(
    Math.ceil(ttlMs / clock.slotLength),
    safeZone === null ? Infinity : Math.floor(safeZone / 2),
    end == null ? Infinity : end - currentSlot - 1,
  );
  const validToSlot = currentSlot + slots;
  const currentLedgerTime = clock.zeroTime + (currentSlot - clock.zeroSlot) * clock.slotLength;
  const validToTime = currentLedgerTime + slots * clock.slotLength;
  if (slots < 1 || !natural(validToSlot) || !natural(validToTime)) {
    throw new Error('No usable Cardano validity window inside the era forecast');
  }
  const eraStartTime = currentLedgerTime - (currentSlot - era.start.slot) * clock.slotLength;
  const validFromTime = Math.max(clock.zeroTime, eraStartTime, currentLedgerTime - backdateMs);
  return { currentSlot, currentLedgerTime, validFromTime, validToSlot, validToTime, slotConfig: clock };
}
