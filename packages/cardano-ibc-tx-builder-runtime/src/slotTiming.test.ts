import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operationalSlotConfig, validityWindow } from './slotTiming';

const era = (slot: number, seconds: number, milliseconds: number, safeZone = 400) => ({
  start: { slot, time: { seconds } }, parameters: { slotLength: { milliseconds }, safeZone },
});

test('a public Shelley clock keeps its own anchor after a longer-slot era', () => {
  const clock = { zeroTime: 201_000, zeroSlot: 10, slotLength: 1000 };
  const summaries = [{ ...era(0, 0, 20_000), end: { slot: 10 } }, era(10, 200, 1000)];
  assert.deepEqual(operationalSlotConfig(1000, summaries, clock), clock);
  assert.throws(() => operationalSlotConfig(0, summaries, clock), /clock mismatch/);
  assert.throws(() => operationalSlotConfig(1000, summaries), /transition/);
  assert.equal(validityWindow(clock, 15, 2000, summaries).validToTime, 208_000);
});

test('a custom clock uses actual slot duration and ignores empty eras', () => {
  const summaries = [{ ...era(0, 0, 1000), end: { slot: 0 } }, era(0, 0, 250)];
  const clock = operationalSlotConfig(5000, summaries);
  const result = validityWindow(clock, 4, 501, summaries);
  assert.equal(result.currentLedgerTime, 6000);
  assert.equal(result.validToSlot, 7);
  assert.equal(result.validToTime, 6750);
  assert.throws(() => validityWindow(clock, 4, 501, [era(0, 0, 500)]), /forecast/);
});

test('even one-second slots use the current era forecast and exclusive end', () => {
  const summaries = [{ ...era(0, 0, 1000, 20), end: { slot: 30 } }, era(30, 30, 2000)];
  const clock = { zeroSlot: 0, zeroTime: 10, slotLength: 1000 };
  assert.equal(validityWindow(clock, 5, 60_000, summaries).validToSlot, 15);
  assert.equal(validityWindow(clock, 25, 60_000, summaries).validToSlot, 29);
  assert.throws(() => validityWindow(clock, 29, 60_000, summaries), /No usable/);
  assert.throws(() => validityWindow(clock, 30, 60_000, summaries), /forecast/);
  assert.throws(() => validityWindow(clock, 31, 60_000, [summaries[0]]), /forecast/);
});
