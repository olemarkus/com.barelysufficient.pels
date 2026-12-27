import { describe, expect, it } from 'vitest';
import { planBatteryEnergy } from '../../lib/battery/planning/planBatteryEnergy';
import type {
  BatteryEnergyHorizon,
  BatteryEnergyModel,
  BatteryEnergyPeriod,
  BatteryEnergyPlan,
} from '../../packages/contracts/src/batteryPlan';

const HOUR_MS = 3_600_000;
const battery = (changes: Partial<BatteryEnergyModel> = {}): BatteryEnergyModel => ({
  capacityKWh: 4,
  gridCharge: { kind: 'any' },
  storedEnergyKWh: 1,
  minimumEnergyKWh: 1,
  maxChargeKW: 3,
  chargeTaper: [],
  maxDischargeKW: 3,
  roundTripEfficiency: 1,
  wearCostPerKWh: 0,
  terminalValuePerKWh: 0,
  ...changes,
});

const period = (index: number, changes: Partial<BatteryEnergyPeriod> = {}): BatteryEnergyPeriod => ({
  startsAtMs: index * HOUR_MS,
  durationMs: HOUR_MS,
  importPrice: 1,
  exportPrice: 0,
  householdDemandKWh: 1,
  otherManagedDemandKWh: 0,
  otherStorageKWh: 0,
  laterSupplyKW: 0,
  solarKWh: 0,
  gridImportLimitKW: 4,
  maxChargeKW: 3,
  ...changes,
});

const planned = (horizon: BatteryEnergyHorizon): Extract<BatteryEnergyPlan, { status: 'planned' }> => {
  const result = planBatteryEnergy(horizon);
  expect(result.status).toBe('planned');
  if (result.status !== 'planned') throw new Error('Expected a feasible test horizon.');
  return result;
};

describe('continuous battery energy planning', () => {
  it('keeps exact off-grid levels and takes the first equal-cost route through two cheap hours', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 1.013, minimumEnergyKWh: 1.007 }),
      periods: [
        period(0, { householdDemandKWh: 0 }),
        period(1, { householdDemandKWh: 0 }),
        period(2, { importPrice: 3, householdDemandKWh: 1.013 }),
      ],
    });
    expect(result.periods.map(step => step.energyAfterKWh)).toEqual([1.02, 2.02, 1.007]);
  });

  it('buys less overnight when solar arrives before the expensive household demand', () => {
    const periods = [
      period(0, { importPrice: 0.1, householdDemandKWh: 0 }),
      period(1, { importPrice: 0.3, solarKWh: 3 }),
      period(2, { importPrice: 0.5, householdDemandKWh: 2 }),
    ];
    const sunny = planned({ battery: battery(), periods });
    const cloudy = planned({ battery: battery(), periods: periods.map(value => ({ ...value, solarKWh: 0 })) });
    expect(sunny.periods[0].batteryPowerKW).toBeCloseTo(0);
    expect(cloudy.periods[0].batteryPowerKW).toBeCloseTo(3);
    expect(sunny.periods[1].reason).toBe('store_solar');
    expect(sunny.terminalEnergyKWh).toBeCloseTo(1);
  });

  it('does not use afternoon solar to justify leaving an expensive morning uncovered', () => {
    const result = planned({
      battery: battery(),
      periods: [
        period(0, { importPrice: 0.1, householdDemandKWh: 0 }),
        period(1, { importPrice: 1, householdDemandKWh: 2 }),
        period(2, { importPrice: 0.1, solarKWh: 4 }),
      ],
    });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(2);
    expect(result.periods[1].gridImportKWh).toBeCloseTo(0);
  });

  it.each([
    { roundTripEfficiency: 0.81, wearCostPerKWh: 0 },
    { roundTripEfficiency: 1, wearCostPerKWh: 0.1 },
  ])('skips a price spread that cannot cover %j', (economics) => {
    const result = planned({
      battery: battery({ capacityKWh: 1, storedEnergyKWh: 0, minimumEnergyKWh: 0, ...economics }),
      periods: [period(0, { householdDemandKWh: 0 }), period(1, { importPrice: 1.05 })],
    });
    expect(result.periods.every(value => Math.abs(value.batteryPowerKW) < 1e-9)).toBe(true);
    expect(result.energyCost).toBeCloseTo(1.05);
  });

  it('accounts for both conversion directions and wear in actual energy costs', () => {
    const result = planned({
      battery: battery({
        capacityKWh: 2,
        gridCharge: { kind: 'any' }, storedEnergyKWh: 0, minimumEnergyKWh: 0,
        roundTripEfficiency: 0.81, wearCostPerKWh: 0.1,
      }),
      periods: [period(0, { householdDemandKWh: 0 }), period(1, { importPrice: 3, householdDemandKWh: 0.81 })],
    });
    expect(result.periods[0].gridImportKWh).toBeCloseTo(1);
    expect(result.periods[0].energyAfterKWh).toBeCloseTo(0.9);
    expect(result.periods[1].batteryPowerKW).toBeCloseTo(-0.81);
    expect(result.wearCost).toBeCloseTo(0.081);
    expect(result.energyCost).toBeCloseTo(1.081);
  });

  it('honours the grid power already booked by EV and other managed commitments', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 0, minimumEnergyKWh: 0 }),
      periods: [
        period(0, { importPrice: 0.1, householdDemandKWh: 0.5, otherManagedDemandKWh: 3.5 }),
        period(1, { importPrice: 2, householdDemandKWh: 2 }),
      ],
    });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(0);
    expect(result.periods[0].gridImportKWh).toBeCloseTo(4);
    expect(result.periods[1].gridImportKWh).toBeCloseTo(2);
  });

  it('keeps a task physical-power reservation separate from its smaller planned energy', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 0, minimumEnergyKWh: 0 }),
      periods: [
        period(0, {
          importPrice: 0.1, householdDemandKWh: 0.5, otherManagedDemandKWh: 0.5,
          maxChargeKW: 0,
        }),
        period(1, { importPrice: 2, householdDemandKWh: 2 }),
      ],
    });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(0);
    expect(result.periods[0].gridImportKWh).toBeCloseTo(1);
    expect(result.energyCost).toBeCloseTo(4.1);
  });

  it('can supply household demand when a physical reservation leaves no room for battery charging', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 3 }),
      periods: [period(0, { householdDemandKWh: 2, maxChargeKW: 0 })],
    });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(-2);
    expect(result.terminalEnergyKWh).toBeCloseTo(1);
  });

  it('supplies a capacity deficit without spending the minimum reserve', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 3 }),
      periods: [period(0, { householdDemandKWh: 3, gridImportLimitKW: 1 })],
    });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(-2);
    expect(result.periods[0].gridImportKWh).toBeCloseTo(1);
    expect(result.terminalEnergyKWh).toBeCloseTo(1);
  });

  it('reports an infeasible import ceiling rather than inventing battery energy', () => {
    expect(planBatteryEnergy({
      battery: battery(), periods: [period(0, { householdDemandKWh: 3, gridImportLimitKW: 1 })],
    })).toEqual({ status: 'infeasible', periodStartsAtMs: 0, reason: 'reserve_or_power_limit' });
    expect(planBatteryEnergy({
      battery: battery({ storedEnergyKWh: 4 }),
      periods: [period(0, { householdDemandKWh: 6, gridImportLimitKW: 1 })],
    })).toEqual({ status: 'infeasible', periodStartsAtMs: 0, reason: 'power_limit' });
  });

  it('never discharges an observed battery further below a newly configured reserve', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 0.4 }),
      periods: [period(0, { householdDemandKWh: 0, importPrice: 0.1 }), period(1, { householdDemandKWh: 2 })],
    });
    for (const value of result.periods) {
      expect(value.energyAfterKWh).toBeGreaterThanOrEqual(Math.min(value.energyBeforeKWh, 1) - 1e-9);
    }
    expect(result.terminalEnergyKWh).toBeGreaterThanOrEqual(1);
  });

  it('never discharges stored energy into solar export, even at a high export price', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 4 }),
      periods: [period(0, { householdDemandKWh: 0.25, solarKWh: 1, exportPrice: 5 })],
    });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(0);
    expect(result.periods[0].gridExportKWh).toBeCloseTo(0.75);
    expect(result.terminalEnergyKWh).toBeCloseTo(4);
  });

  it('accounts for the export income forgone when storing solar', () => {
    const make = (laterImportPrice: number) => planned({
      battery: battery({ capacityKWh: 1, storedEnergyKWh: 0, minimumEnergyKWh: 0 }),
      periods: [
        period(0, { householdDemandKWh: 0, solarKWh: 1, exportPrice: 0.4 }),
        period(1, { importPrice: laterImportPrice }),
      ],
    });
    expect(make(0.3).periods[0].gridExportKWh).toBeCloseTo(1);
    expect(make(0.7).periods[0].reason).toBe('store_solar');
  });

  it('can store negatively priced imports without inventing a later discharge demand', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 0, minimumEnergyKWh: 0, maxChargeKW: 1 }),
      periods: [
        period(0, { householdDemandKWh: 0, importPrice: -0.2 }),
        period(1, { householdDemandKWh: 0, importPrice: 0.1 }),
      ],
    });
    expect(result.periods[0].gridImportKWh).toBeCloseTo(1);
    expect(result.terminalEnergyKWh).toBeCloseTo(1);
    expect(result.energyCost).toBeCloseTo(-0.2);
  });

  it('prices partial and quarter-hour periods by duration across midnight', () => {
    const startsAtMs = Date.parse('2026-10-26T23:50:00Z');
    const result = planned({
      battery: battery({ capacityKWh: 1, storedEnergyKWh: 0, minimumEnergyKWh: 0 }),
      periods: [
        period(0, { startsAtMs, durationMs: 600_000, householdDemandKWh: 0, importPrice: 0.1, gridImportLimitKW: 2 }),
        period(1, { startsAtMs: startsAtMs + 600_000, durationMs: 900_000, householdDemandKWh: 0.3 }),
      ],
    });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(1.8);
    expect(result.periods[1].batteryPowerKW).toBeCloseTo(-1.2);
    expect(result.periods[1].startsAtMs).toBe(startsAtMs + 600_000);
    expect(result.energyCost).toBeCloseTo(0.03);
  });

  it('credits usable energy beyond the horizon instead of forcing an empty endpoint', () => {
    const result = planned({
      battery: battery({ capacityKWh: 2, storedEnergyKWh: 0, minimumEnergyKWh: 0, terminalValuePerKWh: 0.3 }),
      periods: [period(0, { householdDemandKWh: 0, importPrice: 0.1 })],
    });
    expect(result.terminalEnergyKWh).toBeCloseTo(2);
    expect(result.energyCost).toBeCloseTo(0.2);
    expect(result.terminalEnergyValue).toBeCloseTo(0.6);
    expect(result.objectiveCost).toBeCloseTo(-0.4);
  });

  it('breaks equal-cost choices in favour of less battery cycling', () => {
    const result = planned({
      battery: battery({ storedEnergyKWh: 1 }),
      periods: [period(0, { householdDemandKWh: 0 }), period(1)],
    });
    expect(result.periods.every(value => value.reason === 'hold_energy')).toBe(true);
    expect(result.energyCost).toBeCloseTo(1);
  });

  it('starts charging earlier when a taper near full slows the last kWh', () => {
    // 4 kWh must be stored before an expensive hour. Untapered, the two cheapest
    // hours take 2 kWh each; with 1 kW from 4 kWh up, the dearer first hour has to help.
    const periods = [
      period(0, { importPrice: 0.3, householdDemandKWh: 0 }),
      period(1, { importPrice: 0.2, householdDemandKWh: 0 }),
      period(2, { importPrice: 0.2, householdDemandKWh: 0 }),
      period(3, { importPrice: 5, householdDemandKWh: 6, gridImportLimitKW: 10 }),
    ];
    const base = { capacityKWh: 10, storedEnergyKWh: 2, minimumEnergyKWh: 0, maxChargeKW: 2, maxDischargeKW: 6 };
    const untapered = planned({ battery: battery(base), periods });
    const tapered = planned({
      battery: battery({ ...base, chargeTaper: [{ fromEnergyKWh: 4, maxChargeKW: 1 }] }),
      periods,
    });

    expect(untapered.periods.map(entry => entry.batteryPowerKW)).toEqual([0, 2, 2, -6]);
    expect(tapered.periods.map(entry => entry.batteryPowerKW)).toEqual([1, 2, 1, -6]);
    expect(tapered.periods[2].energyAfterKWh).toBeCloseTo(untapered.periods[2].energyAfterKWh, 9);
    expect(tapered.importCost).toBeCloseTo(0.9, 9);
  });

  it('matches an independent exhaustive optimum on a small integral-energy horizon', () => {
    const periods = [0.12, 0.5, 0.2].map((importPrice, index) => period(index, {
      importPrice, householdDemandKWh: 0.5, gridImportLimitKW: 1,
    }));
    const model = battery({
      capacityKWh: 1,
      gridCharge: { kind: 'any' }, storedEnergyKWh: 0.5, minimumEnergyKWh: 0,
      maxChargeKW: 0.5, maxDischargeKW: 0.5, terminalValuePerKWh: 0.05,
    });
    const exhaustive = (index: number, energy: number): number => {
      if (index === periods.length) return -energy * 0.05;
      return Math.min(...[-0.5, 0, 0.5].map(delta => {
        const after = energy + delta;
        if (after < 0 || after > 1) return Infinity;
        const grid = 0.5 + delta;
        return grid * periods[index].importPrice + exhaustive(index + 1, after);
      }));
    };
    expect(planned({ battery: model, periods }).objectiveCost).toBeCloseTo(exhaustive(0, 0.5));
  });

  it('stores unforecast surplus only when its export earns less than the stored energy is worth', () => {
    // Stored, an AC kWh is worth the terminal value after charging loss: 0.5 * sqrt(0.81) = 0.45.
    const store = battery({ terminalValuePerKWh: 0.5, roundTripEfficiency: 0.81 });
    const storesAt = (exportPrice: number): boolean[] => planned({ battery: store, periods: [period(0, { exportPrice })] })
      .periods.map(entry => entry.storesSurplus);
    expect(storesAt(0)).toEqual([true]);
    expect(storesAt(-0.1)).toEqual([true]);
    expect(storesAt(0.4)).toEqual([true]);
    expect(storesAt(0.45)).toEqual([false]);
    expect(storesAt(0.6)).toEqual([false]);
    // Nothing worth storing still exports nothing worth more: an unpriced export stores.
    expect(planned({ battery: battery(), periods: [period(0)] }).periods[0].storesSurplus).toBe(true);
  });

  it('moves only the way the batteries planned before it move in a period', () => {
    // Expensive now: alone this battery supplies the house.
    const charging = planned({
      battery: battery({ storedEnergyKWh: 2 }),
      periods: [period(0, { importPrice: 2, otherStorageKWh: 1 })],
    });
    expect(charging.periods[0].batteryPowerKW).toBeCloseTo(0);
    // Cheap now and dear later: alone this battery buys now.
    const supplying = planned({
      battery: battery({ storedEnergyKWh: 0, terminalValuePerKWh: 3 }),
      periods: [period(0, { importPrice: 0.1, householdDemandKWh: 2, otherStorageKWh: -1 })],
    });
    expect(supplying.periods[0].batteryPowerKW).toBeCloseTo(0);
    expect(supplying.periods[0].gridImportKWh).toBeCloseTo(1);
  });

  it('leaves import above the limit to later batteries only when it holds or supplies, after covering what it can', () => {
    const over = period(0, { householdDemandKWh: 5, gridImportLimitKW: 1, laterSupplyKW: 2 });
    const result = planned({ battery: battery({ storedEnergyKWh: 4, terminalValuePerKWh: 10 }), periods: [over] });
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(-3);
    expect(result.periods[0].gridImportKWh).toBeCloseTo(2);
    // The penalty ranks routes only; the plan reports the import it pays for.
    expect(result.importCost).toBeCloseTo(2);
    // A charge never uses later batteries' supply as room.
    expect(planBatteryEnergy({
      battery: battery({ storedEnergyKWh: 0 }),
      periods: [period(0, { householdDemandKWh: 1, gridImportLimitKW: 1, laterSupplyKW: 3, importPrice: 0.1 }),
        period(1, { importPrice: 5, householdDemandKWh: 0 })],
    })).toMatchObject({ status: 'planned', periods: [{ batteryPowerKW: 0 }, { batteryPowerKW: 0 }] });
  });
});

describe('continuous battery energy planning: a battery whose grid charge has one fixed power', () => {
  // A 2.7 kWh group that charges from the grid only at its full 0.8 kW.
  const fixed = (changes: Partial<BatteryEnergyModel> = {}) => battery({
    capacityKWh: 2.7, storedEnergyKWh: 0.6, minimumEnergyKWh: 0.3, maxChargeKW: 0.8, maxDischargeKW: 0.8,
    gridCharge: { kind: 'fixed', powerKW: 0.8 }, ...changes,
  });
  // A cheap night hour, then an expensive evening hour the battery could supply.
  const cheapThenDear = (changes: Partial<BatteryEnergyPeriod> = {}) => [
    period(0, { importPrice: 0.1, householdDemandKWh: 0.2, ...changes }),
    period(1, { importPrice: 1, householdDemandKWh: 0.8 }),
  ];

  it('plans a grid charge at the full fixed power when the import ceiling fits it', () => {
    const result = planned({ battery: fixed(), periods: cheapThenDear() });
    expect(result.periods[0]).toMatchObject({ reason: 'charge_grid', batteryPowerKW: 0.8 });
  });

  it('never plans a partial grid charge: with room for less than the fixed power it charges nothing from the grid', () => {
    const result = planned({ battery: fixed(), periods: cheapThenDear({ gridImportLimitKW: 0.7 }) });
    expect(result.periods[0].reason).not.toBe('charge_grid');
    expect(result.periods[0].batteryPowerKW).toBeLessThanOrEqual(1e-9);
  });

  it('plans every grid charge at exactly the fixed power, never between', () => {
    const periods = [0, 1, 2, 3].map(index => period(index, { importPrice: 0.1 + index * 0.01, householdDemandKWh: 0.1 }))
      .concat(period(4, { importPrice: 1, householdDemandKWh: 2 }));
    const result = planned({ battery: fixed({ storedEnergyKWh: 0.3 }), periods });
    for (const value of result.periods.filter(entry => entry.reason === 'charge_grid')) {
      expect(value.batteryPowerKW).toBe(0.8);
    }
    expect(result.periods.some(entry => entry.reason === 'charge_grid')).toBe(true);
  });

  it('still stores a surplus smaller than the fixed power', () => {
    // Equal prices and a lossy round trip: buying to store never pays, keeping free solar does.
    const result = planned({
      battery: fixed({ roundTripEfficiency: 0.9 }),
      periods: [
        period(0, { importPrice: 0.3, householdDemandKWh: 0.2, solarKWh: 0.5 }),
        period(1, { importPrice: 0.3, householdDemandKWh: 0.8 }),
      ],
    });
    expect(result.periods[0].reason).toBe('store_solar');
    expect(result.periods[0].batteryPowerKW).toBeCloseTo(0.3, 1);
  });

  it('leaves a battery that charges at any power planning a partial grid charge as before', () => {
    const result = planned({
      battery: fixed({ gridCharge: { kind: 'any' } }),
      periods: cheapThenDear({ gridImportLimitKW: 0.7 }),
    });
    expect(result.periods[0].reason).toBe('charge_grid');
    expect(result.periods[0].batteryPowerKW).toBeGreaterThan(0.3);
    expect(result.periods[0].batteryPowerKW).toBeLessThan(0.8);
  });
});
