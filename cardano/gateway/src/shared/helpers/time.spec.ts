import { ogmiosRequest } from './ogmios';
import { computeLedgerAnchoredValidityWindow, ledgerVisibleValidityUpperBoundMs, queryLedgerTime, queryLocalSlotConfig } from './time';

jest.mock('./ogmios', () => ({ ogmiosRequest: jest.fn() }));

describe('local slot timing', () => {
  const zeroTime = Date.parse('2025-12-31T00:00:00Z');
  const originalFetch = global.fetch;
  const era = (milliseconds: number, safeZone: number | null) => ({
    start: { slot: 0, time: { seconds: 0 } }, parameters: { safeZone, slotLength: { milliseconds } },
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.resetAllMocks();
  });

  it('reads sub-second slots from era summaries', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true, json: async () => ({ result: '2025-12-31T00:00:00Z' }),
    });
    (ogmiosRequest as jest.Mock).mockResolvedValue([era(100, 576)]);
    await expect(queryLocalSlotConfig('http://ogmios')).resolves.toEqual({
      zeroTime, zeroSlot: 0, slotLength: 100,
    });
  });

  it('keeps sub-second transaction bounds inside the node forecast', async () => {
    (ogmiosRequest as jest.Mock)
      .mockResolvedValueOnce({ slot: 105, id: 'tip' })
      .mockResolvedValueOnce([era(100, 576)]);
    const result = await computeLedgerAnchoredValidityWindow(
      'http://ogmios', { zeroTime, zeroSlot: 0, slotLength: 100 }, 120_000,
    );
    expect(result.currentLedgerTime).toBe(zeroTime + 10_500);
    expect(result.validToSlot).toBe(393);
    expect(result.validToTime).toBe(zeroTime + 39_300);
  });

  it('preserves one-second public-network validity windows', async () => {
    (ogmiosRequest as jest.Mock).mockResolvedValueOnce({ slot: 105, id: 'tip' }).mockResolvedValueOnce([era(1000, 576)]);
    const result = await computeLedgerAnchoredValidityWindow(
      'http://ogmios', { zeroTime, zeroSlot: 0, slotLength: 1000 }, 120_000,
    );
    expect(result.validToSlot).toBe(225);
    expect(ogmiosRequest).toHaveBeenCalledTimes(2);
  });

  it('rejects a missing forecast instead of constructing unbounded local transactions', async () => {
    (ogmiosRequest as jest.Mock)
      .mockResolvedValueOnce({ slot: 105, id: 'tip' })
      .mockResolvedValueOnce([era(100, null)]);
    await expect(computeLedgerAnchoredValidityWindow(
      'http://ogmios', { zeroTime, zeroSlot: 0, slotLength: 100 }, 120_000,
    )).rejects.toThrow('forecast safe zone');
  });
});

describe('authoritative ledger time', () => {
  afterEach(() => jest.resetAllMocks());

  it('uses the node tip with sub-second slots and a nonzero slot origin', async () => {
    (ogmiosRequest as jest.Mock).mockResolvedValue({ slot: 110, id: 'tip' });
    const wallClock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await expect(queryLedgerTime('http://ogmios', { zeroTime: 1500, zeroSlot: 100, slotLength: 200 }))
        .resolves.toEqual({ currentSlot: 110, currentLedgerTime: 3500 });
      expect(ogmiosRequest).toHaveBeenCalledWith('http://ogmios', 'queryNetwork/tip', {});
      expect(ogmiosRequest).toHaveBeenCalledTimes(1);
    } finally {
      wallClock.mockRestore();
    }
  });

  it.each([NaN, Infinity, -1, 1.5])('rejects invalid ledger slot %s', async (slot) => {
    (ogmiosRequest as jest.Mock).mockResolvedValue({ slot, id: 'tip' });
    await expect(queryLedgerTime('http://ogmios', { zeroTime: 0, zeroSlot: 0, slotLength: 1000 }))
      .rejects.toThrow('invalid ledger clock');
  });

  it('propagates a failed tip query without falling back to local time', async () => {
    (ogmiosRequest as jest.Mock).mockRejectedValue(new Error('node unavailable'));
    await expect(queryLedgerTime('http://ogmios', { zeroTime: 0, zeroSlot: 0, slotLength: 1000 }))
      .rejects.toThrow('node unavailable');
  });

  it('rejects invalid slot origins before querying the node', async () => {
    await expect(queryLedgerTime('http://ogmios', { zeroTime: 0, zeroSlot: NaN, slotLength: 1000 }))
      .rejects.toThrow('slot configuration');
    expect(ogmiosRequest).not.toHaveBeenCalled();
  });
});

describe('ledgerVisibleValidityUpperBoundMs', () => {
  const slotConfig = { zeroTime: 1_500, zeroSlot: 10, slotLength: 1_000 };

  it('normalizes a non-slot-aligned bound to the enclosing slot start', () => {
    expect(ledgerVisibleValidityUpperBoundMs(4_750, slotConfig)).toBe(4_500);
  });

  it('preserves an exact slot boundary', () => {
    expect(ledgerVisibleValidityUpperBoundMs(4_500, slotConfig)).toBe(4_500);
  });

  it('rejects an invalid slot configuration', () => {
    expect(() => ledgerVisibleValidityUpperBoundMs(4_500, { ...slotConfig, slotLength: 0 })).toThrow(
      'Invalid Cardano validity upper bound or slot configuration',
    );
  });
});
