// End-to-end proof that smart tasks actively prefer cheaper hours over more
// expensive ones, using a RELATIVE price comparison (raw-price ratio, not an
// absolute band).
//
// It drives the REAL evaluation, nothing mocked in the middle: device temperature,
// prices and the clock go in, the saved plan is the recorder's own, and the
// assertion target is the FINAL device decision. `kind: 'planned'` means the device
// runs this hour; `kind: 'idle'` means it is held off so a cheaper hour carries the
// load. Everything is held equal across scenarios except the relative price of the
// hours, so any change in the decision is attributable to price alone.
//
// See notes/deferred-load-objectives/execution-adaptation.md (work item 2).
import { describe, expect, it } from 'vitest';
import { runHeaterTask } from '../helpers/heaterTaskSimulation';

type CycleResult = { coveredLater: boolean; decisionKind: string; runs: boolean };

// The saved plan books every hour of a 6-hour window for a cold tank (the 1 kW
// element, one hour each). By `currentHourIndex`:30 a warm refill has left about
// 1.4 kWh to go, which the later booked hours cover several times over. Held
// constant across the price scenarios below; only the price curve changes.
const baseCycle = (prices: readonly number[], currentHourIndex = 0): CycleResult => {
  const atMinute = currentHourIndex * 60 + 30;
  const { cycles } = runHeaterTask({
    prices, steps: [1], needKWh: 9, untilMinute: atMinute + 1,
    remainingKWhAtMinute: { [atMinute]: 1.4 },
  });
  const cycle = cycles.at(-1)!;
  return { coveredLater: cycle.coveredLater, decisionKind: cycle.kind, runs: cycle.kind === 'planned' };
};

describe('smart-task price deferral — e2e (cheap hours actively preferred)', () => {
  it('DEFERS an expensive current hour when the next booked hour is cheaper', () => {
    // Now = expensive hour 0 (100 øre); the next booked hour is cheaper (50 øre).
    const result = baseCycle([100, 50, 50, 50, 50, 50]);

    expect(result.coveredLater).toBe(true);
    expect(result.decisionKind).toBe('idle'); // held off — a cheaper hour carries the load
    expect(result.runs).toBe(false);
  });

  it('RUNS in a cheap current hour when the next hour is not cheaper — only the curve changed', () => {
    // Identical bookings and need; ONLY the price curve is flipped
    // so the current hour is the cheap one and the next is dear. The device runs.
    const result = baseCycle([50, 100, 100, 100, 100, 100]);

    expect(result.coveredLater).toBe(false);
    expect(result.decisionKind).toBe('planned'); // runs — this IS the cheap hour
    expect(result.runs).toBe(true);
  });

  it('uses a RELATIVE comparison: scaling every price 10× (or tiny) keeps the same decision', () => {
    // If the test were an absolute price band, multiplying all prices by 10 (or
    // shrinking them) would change the outcome. It does not — only the ratio
    // between hours matters.
    expect(baseCycle([1000, 500, 500, 500, 500, 500]).runs).toBe(false); // still defers the (huge) expensive hour
    expect(baseCycle([1, 0.5, 0.5, 0.5, 0.5, 0.5]).runs).toBe(false); //   still defers the (tiny) expensive hour
    // And the flipped curve still runs at every scale.
    expect(baseCycle([500, 1000, 1000, 1000, 1000, 1000]).runs).toBe(true);
    expect(baseCycle([0.5, 1, 1, 1, 1, 1]).runs).toBe(true);
  });

  it('requires a MEANINGFUL gap: a sub-5%-margin saving does not trigger deferral', () => {
    // Next hour only ~3% cheaper (97 vs 100) — below the 5% relative margin, so
    // the device keeps the safer earlier slot and runs now.
    expect(baseCycle([100, 97, 97, 97, 97, 97]).runs).toBe(true);
    // Next hour ~6% cheaper (94 vs 100) — clears the margin, so it defers.
    expect(baseCycle([100, 94, 94, 94, 94, 94]).runs).toBe(false);
  });

  it('treats free/negative prices by sign: defers toward a paid (negative) hour, runs when now is free', () => {
    // A later NEGATIVE price (you are paid to consume) is unambiguously cheaper —
    // defer the load into it.
    expect(baseCycle([100, -5, 50, 50, 50, 50]).runs).toBe(false);
    // When the CURRENT hour is free (0) there is nothing to save by waiting — just
    // run now rather than deferring on a meaningless ratio.
    expect(baseCycle([0, 50, 50, 50, 50, 50]).runs).toBe(true);
  });

  it('walks a window with one expensive hour and shifts the load past it', () => {
    // The headline behaviour: as the clock advances hour by hour, the device
    // holds off during the single
    // expensive hour and then runs through the cheap window, actively shifting
    // its load away from the expensive hour.
    const prices = [100, 50, 50, 50, 50, 50];
    const decisions = [0, 1, 2, 3].map((hour) => baseCycle(prices, hour).runs);

    expect(decisions).toEqual([
      false, // hour 0 (100 øre) — deferred: the next booked hour is cheaper
      true, //  hour 1 ( 50 øre) — runs in the cheap window
      true, //  hour 2 ( 50 øre) — runs in the cheap window
      true, //  hour 3 ( 50 øre) — runs in the cheap window
    ]);
  });
});
