import { describe, expect, it } from 'vitest';
import { resolveDailyTemperatures } from '../../lib/weather/dailyTemperatures';
import type {
  MetDaySummary, WeatherDailyRecord, WeatherHistoryState,
} from '../../packages/contracts/src/weatherAdvisorTypes';

const record = (dateKey: string, tempMeanC: number, partialTemp = false): WeatherDailyRecord => ({
  dateKey, tempMeanC, tempMinC: tempMeanC, tempMaxC: tempMeanC, tempSampleCount: 24,
  quality: { partialTemp, missingKwh: true, unreliablePower: false, backfilled: false },
});
const met = (dateKey: string, meanTempC: number, hourCount = 24): MetDaySummary => ({
  dateKey, meanTempC, minTempC: meanTempC, maxTempC: meanTempC, hourCount, fullDayCoverage: hourCount === 24,
});
const state = (overrides: Partial<WeatherHistoryState>): WeatherHistoryState => ({
  version: 1, records: [record('2026-11-29', 2), record('2026-11-30', 6)], ...overrides,
} as WeatherHistoryState);
const forecast = (...days: MetDaySummary[]) => ({
  metForecast: { byDay: Object.fromEntries(days.map((day) => [day.dateKey, day])), fetchedAtMs: 0 },
});
const TODAY = '2026-12-01';

describe('daily temperatures', () => {
  it('reads the observed mean of full days only', () => {
    const read = resolveDailyTemperatures(state({ records: [record('2026-11-29', 2), record('2026-11-30', 6, true)] }));
    expect(read.observedMeanC('2026-11-29')).toBe(2);
    expect(read.observedMeanC('2026-11-30')).toBeUndefined();
    expect(read.observedMeanC('2026-11-28')).toBeUndefined();
  });

  it('expects the forecast mean of a day it covers', () => {
    const read = resolveDailyTemperatures(state(forecast(met(TODAY, -3), met('2026-12-02', -8))));
    expect(read.expectedMeanC(TODAY)).toBe(-3);
    expect(read.expectedMeanC('2026-12-02')).toBe(-8);
  });

  it('completes a forecast fetched during the day with the samples of the hours before it', () => {
    const accumulators = { [TODAY]: { sumC: 32, count: 16, minC: 2, maxC: 2 } };
    // 16 hours at 2 °C and the last 8 at -4 °C.
    expect(resolveDailyTemperatures(state({ ...forecast(met(TODAY, -4, 8)), accumulators })).expectedMeanC(TODAY))
      .toBeCloseTo(0, 12);
    expect(resolveDailyTemperatures(state(forecast(met(TODAY, -4, 8)))).expectedMeanC(TODAY)).toBe(-4);
  });

  it('expects the last week where there is no forecast, and nothing without either', () => {
    expect(resolveDailyTemperatures(state({})).expectedMeanC(TODAY)).toBe(4);
    expect(resolveDailyTemperatures(state({ records: [] })).expectedMeanC(TODAY)).toBeUndefined();
  });
});
