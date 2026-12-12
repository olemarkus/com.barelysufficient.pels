import {
  buildHouseLoadForecastKWh,
  buildGrossUncontrolledReserveFloors,
  resolveUncontrolledReserve,
  resolveRemainingCaps,
  resolveRemainingFloors,
} from '../../lib/dailyBudget/dailyBudgetPlanCaps';
import { buildDayContext } from '../../lib/dailyBudget/dailyBudgetState';
import { observedHourlyStatsFixture } from '../helpers/observedHourlyStatsFixture';

describe('daily budget plan caps/floors', () => {
  const context = buildDayContext(Date.UTC(2024, 0, 1, 0, 0, 0), 'UTC', { buckets: {} });

  it('uses available observed cap directly when only uncontrolled observed cap exists', () => {
    const observedStats = observedHourlyStatsFixture({
      profileObservedMaxUncontrolledKWh: [1, ...Array.from({ length: 23 }, () => 0)],
      profileObservedMaxControlledKWh: Array.from({ length: 24 }, () => 0),
    });
    const result = resolveRemainingCaps(context, observedStats, null, 0, 0, 0);

    // 1.0 kWh observed max with 20% margin => 1.2 kWh cap for the hour.
    expect(result[0]).toBeCloseTo(1.2, 6);
  });

  it('uses available observed floor directly when only uncontrolled observed floor exists', () => {
    const observedStats = observedHourlyStatsFixture({
      profileObservedMinUncontrolledKWh: [1, ...Array.from({ length: 23 }, () => 0)],
      profileObservedMinControlledKWh: Array.from({ length: 24 }, () => 0),
    });
    const result = resolveRemainingFloors(context, 0.3, observedStats, 0, 0, 0);

    // 1.0 kWh observed min with 20% margin => 0.8 kWh floor for the hour.
    expect(result.floors[0]).toBeCloseTo(0.8, 6);
  });

  it('reserves uncontrolled load from p50-p75 without discounting by peak margin', () => {
    const observedStats = observedHourlyStatsFixture({
      profileObservedMinUncontrolledKWh: [1, ...Array.from({ length: 23 }, () => 0)],
      profileObservedMinControlledKWh: Array.from({ length: 24 }, () => 0),
      profileObservedP50UncontrolledKWh: [2, ...Array.from({ length: 23 }, () => 0)],
      profileObservedP75UncontrolledKWh: [3, ...Array.from({ length: 23 }, () => 0)],
      profileObservedP90UncontrolledKWh: [5, ...Array.from({ length: 23 }, () => 0)],
      profileObservedUncontrolledSampleCounts: [30, ...Array.from({ length: 23 }, () => 0)],
    });
    const result = resolveRemainingFloors(context, 0, observedStats, 0, 0, 0);

    expect(result.floors[0]).toBeGreaterThan(2);
    expect(result.floors[0]).toBeLessThanOrEqual(3);
    expect(result.floors[0]).not.toBeCloseTo(0.8, 6);
    expect(result.diagnostics.hours[0]?.reasonCode).toBe('volatile_hour');
  });

  it('caps the adaptive reserve at p75 in balanced mode', () => {
    const result = resolveUncontrolledReserve({
      hour: 0,
      p50: 1,
      p75: 2,
      p90: 10,
      samples: 30,
    });

    expect(result.reservedUncontrolledKWh).toBeCloseTo(2, 6);
    expect(result.diagnostic.quantileUsed).toBeCloseTo(0.75, 6);
  });

  it('can reserve into the p75-p90 tail in conservative mode', () => {
    const balanced = resolveUncontrolledReserve({
      hour: 0,
      p50: 1,
      p75: 2,
      p90: 10,
      samples: 30,
      reserveAggressiveness: 0,
    });
    const conservative = resolveUncontrolledReserve({
      hour: 0,
      p50: 1,
      p75: 2,
      p90: 10,
      samples: 30,
      reserveAggressiveness: 1,
    });

    expect(balanced.reservedUncontrolledKWh).toBeCloseTo(2, 6);
    expect(conservative.diagnostic.quantileUsed).toBeCloseTo(0.85, 6);
    expect(conservative.reservedUncontrolledKWh).toBeGreaterThan(balanced.reservedUncontrolledKWh);
    expect(conservative.reservedUncontrolledKWh).toBeLessThan(10);
  });

  it('does not mark stable conservative reserve hours as volatile', () => {
    const result = resolveUncontrolledReserve({
      hour: 0,
      p50: 2,
      p75: 2,
      p90: 2,
      samples: 30,
      reserveAggressiveness: 1,
    });

    expect(result.reservedUncontrolledKWh).toBeCloseTo(2, 6);
    expect(result.diagnostic.reasonCode).toBe('median_default');
  });

  describe('house-load forecast while Daily budget is off', () => {
    const hourly = (value: number) => Array.from({ length: 24 }, () => value);
    const observedEveryHour = () => observedHourlyStatsFixture({
      profileObservedP50GrossUncontrolledKWh: hourly(2),
      profileObservedP75GrossUncontrolledKWh: hourly(2.5),
      profileObservedP90GrossUncontrolledKWh: hourly(3),
      profileObservedGrossUncontrolledSampleCounts: hourly(5),
    });

    it('publishes the same gross reserve a budget plan uses once every remaining hour is observed', () => {
      const observedStats = observedEveryHour();
      const forecast = buildHouseLoadForecastKWh(context, observedStats, 6, 0.3);
      expect(forecast).toEqual(buildGrossUncontrolledReserveFloors(context, observedStats, 6, 0.3));
      expect(forecast?.slice(0, 6)).toEqual(hourly(0).slice(0, 6));
      expect(forecast?.[6]).toBeGreaterThanOrEqual(2);
      expect(forecast?.[6]).toBeLessThanOrEqual(3);
    });

    it('has no forecast while a remaining hour has no observation', () => {
      const observedStats = observedEveryHour();
      observedStats.profileObservedGrossUncontrolledSampleCounts[20] = 0;
      expect(buildHouseLoadForecastKWh(context, observedStats, 6, 0.3)).toBeUndefined();
      // An elapsed hour without observations does not matter.
      expect(buildHouseLoadForecastKWh(context, observedStats, 21, 0.3)).toBeDefined();
    });
  });
});
