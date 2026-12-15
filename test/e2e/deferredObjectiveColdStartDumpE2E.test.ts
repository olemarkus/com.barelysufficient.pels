// Regression guard for a cold tank at the start of an expensive window that dumped
// its whole catch-up into the most expensive hour while the cheap window sat unused.
//
// The cold tank needs ~19 kWh, and each hour is booked at the heater's `low` step
// (1.25 kW), so the bookings spill onto the 86-øre hours. A tank PELS drives runs its
// real ~5 kW element, which is fast enough to finish entirely inside the 73-øre
// window. The expensive hours must therefore carry ~no load.
import { describe, expect, it } from 'vitest';
import { runHeaterTask } from '../helpers/heaterTaskSimulation';

// 18:00 and 19:00 are dear, 20:00 to 06:00 cheap.
const EXPENSIVE = 86.1;
const CHEAP = 73.0;
const PRICES = [EXPENSIVE, EXPENSIVE, ...Array.from({ length: 10 }, () => CHEAP)];

describe('cold-start expensive-hour dump (regression guard)', () => {
  const { cycles, remainingKWh } = runHeaterTask({ prices: PRICES, steps: [1.25, 5], needKWh: 19 });
  const consumedAt = (price: number): number => cycles
    .filter((cycle) => cycle.price === price)
    .reduce((sum, cycle) => sum + cycle.deliveredKWh, 0);

  it('reaches the target by the deadline (the task still succeeds)', () => {
    expect(remainingKWh).toBeCloseTo(0);
  });

  it('does NOT burn the cold-start catch-up in the expensive hours', () => {
    expect(consumedAt(EXPENSIVE)).toBeLessThanOrEqual(0.5);
  });

  it('delivers essentially all of the energy in the cheap window', () => {
    expect(consumedAt(CHEAP)).toBeGreaterThan(consumedAt(EXPENSIVE) * 10);
  });
});
