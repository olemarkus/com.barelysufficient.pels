import {
  computeProjectedPeriodEnergyKWh,
  isProjectedOverHardCap,
  resolveCapacityPeriodProjection,
} from '../../lib/plan/capacityPeriodProjection';

describe('computeProjectedPeriodEnergyKWh', () => {
  it('projects used energy plus the current draw over the remaining minutes', () => {
    expect(computeProjectedPeriodEnergyKWh(1.9, 5.2, 30)).toBeCloseTo(4.5, 5);
  });

  it('returns the used energy at the period boundary (no minutes remaining)', () => {
    expect(computeProjectedPeriodEnergyKWh(3.4, 9, 0)).toBeCloseTo(3.4, 5);
  });

  it('keeps billed import unchanged while the home exports', () => {
    expect(computeProjectedPeriodEnergyKWh(0.3, -2.0, 46)).toBeCloseTo(0.3, 8);
  });

  it('does not let export subtract billed import already used', () => {
    expect(computeProjectedPeriodEnergyKWh(0.9, -6, 1)).toBeCloseTo(0.9, 8);
  });

  it('projects positive import through the remaining period', () => {
    expect(computeProjectedPeriodEnergyKWh(0.9, 6, 1)).toBeCloseTo(1, 8);
  });
});

describe('isProjectedOverHardCap', () => {
  it('is strict: a projection exactly at the cap holds the tariff step', () => {
    expect(isProjectedOverHardCap(5.0, 5.0)).toBe(false);
    expect(isProjectedOverHardCap(5.01, 5.0)).toBe(true);
  });
});

describe('resolveCapacityPeriodProjection', () => {
  type ProjectionInput = Parameters<typeof resolveCapacityPeriodProjection>[0];
  const meta = (overrides: Partial<ProjectionInput>): ProjectionInput => ({
    totalKw: 5.04,
    usedKWh: 2.5,
    minutesRemaining: 30,
    hardCapLimitKw: 5,
    capacityPeriodMinutes: 60,
    capacitySoftLimitKw: 4.8,
    capacityPeriodCoverageComplete: true,
    ...overrides,
  });

  it('judges the unrounded figures: 5.04 kW for 30 min on 2.50 kWh lands past a 5 kW hour', () => {
    const projection = resolveCapacityPeriodProjection(meta({}));
    expect(projection).toEqual({ kind: 'projected', projectedKWh: expect.closeTo(5.02, 8), overHardCap: true });
  });

  it('is not over while the draw is above the cap but the hour is on track', () => {
    // 1.9 kWh + 5.2 kW for 28 min = 4.33 kWh: the cap is an hourly average.
    expect(resolveCapacityPeriodProjection(meta({ usedKWh: 1.9, totalKw: 5.2, minutesRemaining: 28 })))
      .toEqual({ kind: 'projected', projectedKWh: expect.closeTo(4.327, 3), overHardCap: false });
  });

  it('uses the 15-minute period energy of the cap', () => {
    // 1.2 kWh used + 4 kW for 3 min = 1.4 kWh against 5 kW × 15 min = 1.25 kWh.
    expect(resolveCapacityPeriodProjection(meta({
      capacityPeriodMinutes: 15, usedKWh: 1.2, totalKw: 4, minutesRemaining: 3,
    }))).toMatchObject({ kind: 'projected', overHardCap: true });
  });

  it('follows the period as live control would have it in Simulation mode', () => {
    expect(resolveCapacityPeriodProjection(meta({ withControlOn: { usedKWh: 1, drawKw: 2 } })))
      .toEqual({ kind: 'projected', projectedKWh: 2, overHardCap: false });
  });

  it('has no trajectory while Capacity limit is off or the period is only partly observed', () => {
    expect(resolveCapacityPeriodProjection(meta({ capacitySoftLimitKw: null }))).toEqual({ kind: 'none' });
    expect(resolveCapacityPeriodProjection(meta({ capacityPeriodCoverageComplete: false }))).toEqual({ kind: 'none' });
  });
});
