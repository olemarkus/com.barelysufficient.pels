import { describe, expect, it } from 'vitest';
import { runHeaterTask, type HeaterCycle } from '../helpers/heaterTaskSimulation';

// "Does what is left fit the later, cheaper booked periods?", asked of water
// heaters over a whole task through the real evaluator, recorder and admission.
const HEATERS = [
  { name: 'stepped', steps: [1.25, 2.5, 5] },
  { name: 'on/off', steps: [3] },
] as const;

const deliveredAt = (cycles: readonly HeaterCycle[], price: number): number => (
  cycles.filter((cycle) => cycle.price === price).reduce((sum, cycle) => sum + cycle.deliveredKWh, 0)
);
const trace = (cycles: readonly HeaterCycle[]): string => cycles
  .filter((c) => c.minute % 5 === 0)
  .map((c) => `${Math.floor(c.minute / 60)}:${String(c.minute % 60).padStart(2, '0')} @${c.price} ${c.kind} ${c.remainingKWh.toFixed(2)}`)
  .join('\n');

describe.each(HEATERS)('does a $name water heater need the current period?', ({ steps }) => {
  it('waits through the dear hours and finishes in the cheap ones', () => {
    const { cycles, remainingKWh } = runHeaterTask({ prices: [90, 90, 40, 40, 40, 90], steps, needKWh: 6 });
    expect(deliveredAt(cycles, 90), trace(cycles)).toBeCloseTo(0);
    expect(remainingKWh).toBeCloseTo(0);
  });

  it('heats in the dear hours again when a shower after a skipped one no longer fits', () => {
    // Until 01:00 the rest fits the two cheap hours. The shower leaves more than they hold.
    const cheapRoomKWh = 2 * Math.max(...steps);
    const { cycles, remainingKWh } = runHeaterTask({
      prices: [90, 90, 90, 40, 40, 90], steps, needKWh: cheapRoomKWh - 1,
      remainingKWhAtMinute: { 60: cheapRoomKWh + 2 },
    });
    expect(cycles.filter((c) => c.minute < 60).every((c) => c.kind === 'idle'), trace(cycles)).toBe(true);
    // An hour the saved plan skipped is booked again at the next hourly settle.
    expect(cycles.some((c) => c.minute >= 60 && c.minute < 180 && c.kind === 'planned'), trace(cycles)).toBe(true);
    expect(remainingKWh, trace(cycles)).toBeCloseTo(0);
  });

  it('finishes on time when the cheap hours turn out too small', () => {
    // The element gives 60 % of its rating, so the cheap hours hold less than promised.
    const ratedKw = Math.max(...steps);
    const { cycles, remainingKWh } = runHeaterTask({
      prices: [90, 90, 40, 60, 60, 90], steps, needKWh: ratedKw * 1.5, deliveredKw: ratedKw * 0.6,
    });
    expect(remainingKWh, trace(cycles)).toBeCloseTo(0);
  });

  it('never counts the last hour before ready-by as a cheaper one', () => {
    const { cycles } = runHeaterTask({ prices: [90, 90, 90, 90, 90, 40], steps, needKWh: 2 });
    expect(cycles.some((c) => c.coveredLater), trace(cycles)).toBe(false);
  });
});

it('answers once per quarter hour, however the tank temperature moves within it', () => {
  // 5 kWh fits the cheap hours and 12 does not; the reading swings between the two.
  const swing = Object.fromEntries([0, 10, 20].map((minute) => [minute, 5])
    .concat([5, 15, 25].map((minute) => [minute, 12])));
  const { cycles } = runHeaterTask({
    prices: [90, 90, 90, 40, 40, 90], steps: [1.25, 2.5, 5], needKWh: 5, untilMinute: 30, remainingKWhAtMinute: swing,
  });
  for (const quarter of [0, 1]) {
    const answers = cycles.filter((c) => Math.floor(c.minute / 15) === quarter).map((c) => c.coveredLater);
    expect(new Set(answers).size, trace(cycles)).toBe(1);
  }
});
