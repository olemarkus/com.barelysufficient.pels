import { describe, expect, it, vi } from 'vitest';
import { TemperatureAdjustedHourlyEnergy } from '../../lib/loadForecast/temperatureAdjustedEnergy';
import { DeviceHourlyEnergyHistory } from '../../lib/power/deviceHourlyEnergy';
import type { DailyTemperatures } from '../../lib/ports/dailyTemperature';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse('2026-12-01T12:20:00Z');
const MIDNIGHT = Date.parse('2026-12-01T00:00:00Z');
const TOMORROW_05 = MIDNIGHT + DAY_MS + 5 * HOUR_MS;

/** Mean temperature of the day `daysAgo` days before today: 0 to 8 °C, 4 °C on average over 27 days. */
const temperatureOf = (daysAgo: number): number => (daysAgo * 4) % 9;
const dateKeyOf = (daysAgo: number): string => new Date(MIDNIGHT - daysAgo * DAY_MS).toISOString().slice(0, 10);

/** `days` complete days, each hour of a day at `hourKWh(daysAgo)`. */
const historyOf = (days: number, hourKWh: (daysAgo: number) => number): Record<string, number> => (
  Object.fromEntries(Array.from({ length: days * 24 }, (_, index) => {
    const daysAgo = Math.floor(index / 24) + 1;
    return [new Date(MIDNIGHT - daysAgo * DAY_MS + (index % 24) * HOUR_MS).toISOString(), hourKWh(daysAgo)];
  }))
);

const temperaturesOf = (expectedC: number | undefined): DailyTemperatures => {
  const observed = new Map(Array.from({ length: 40 }, (_, index) => [dateKeyOf(index + 1), temperatureOf(index + 1)]));
  return { observedMeanC: (dateKey) => observed.get(dateKey), expectedMeanC: () => expectedC };
};

const adjusted = (hours: Record<string, number>, temperatures: DailyTemperatures | undefined) => (
  new TemperatureAdjustedHourlyEnergy(new DeviceHourlyEnergyHistory({
    getState: () => ({ deviceBuckets: { heater: hours } }), getHistoryRevision: () => 0, isHistoryRead: () => true,
  }, () => 'UTC'), { read: () => temperatures })
);

const hourKWh = (source: TemperatureAdjustedHourlyEnergy): number | undefined => {
  const read = source.read('heater', NOW);
  if (read.kind !== 'learned_day') throw new Error('Expected a learned day');
  return read.hourAt(TOMORROW_05)?.meanKWh;
};

const highestKWh = (source: TemperatureAdjustedHourlyEnergy): number | undefined => {
  const read = source.read('heater', NOW);
  if (read.kind !== 'learned_day') throw new Error('Expected a learned day');
  return read.highestKWhAt(TOMORROW_05);
};

/** A room heater: 1 kW at 0 °C and 0.1 kW less per degree warmer, so 0.6 kW on average. */
const heating = historyOf(27, (daysAgo) => 1 - 0.1 * temperatureOf(daysAgo));

describe('temperature-adjusted hourly energy', () => {
  it('scales a heater from its mean to the temperature expected on the day of the hour', () => {
    expect(hourKWh(adjusted(heating, temperaturesOf(4)))).toBeCloseTo(0.6, 6);
    expect(hourKWh(adjusted(heating, temperaturesOf(-6)))).toBeCloseTo(1.6, 6);
    expect(hourKWh(adjusted(heating, temperaturesOf(8)))).toBeCloseTo(0.2, 6);
    // Warmer than any heating need is no draw, never a negative one.
    expect(hourKWh(adjusted(heating, temperaturesOf(20)))).toBe(0);
  });

  it('scales a day like its hours, and leaves what today has drawn', () => {
    const read = adjusted(heating, temperaturesOf(-6)).read('heater', NOW);
    if (read.kind !== 'learned_day') throw new Error('Expected a learned day');
    expect(read.day.expectedKWh(MIDNIGHT + DAY_MS)).toBeCloseTo(24 * 1.6, 5);
    expect(read.day.todayKWh).toBe(0);
  });

  it('takes the highest day after moving every day to the expected temperature', () => {
    // 0.3 kWh above its line on an 8 °C day, so 0.5 kWh there and 1 kWh on the coldest days.
    const heavy = historyOf(27, (daysAgo) => 1 - 0.1 * temperatureOf(daysAgo) + (daysAgo === 2 ? 0.3 : 0));
    expect(temperatureOf(2)).toBe(8);
    expect(highestKWh(adjusted(heavy, undefined))).toBeCloseTo(1, 12);
    // On its line a day uses 0.6 kWh at 4 °C and 1.6 kWh at -6 °C; the heavy day stays about 0.3 above it.
    const atMean = highestKWh(adjusted(heavy, temperaturesOf(4))) ?? NaN;
    const inCold = highestKWh(adjusted(heavy, temperaturesOf(-6))) ?? NaN;
    expect(Math.abs(atMean - 0.9)).toBeLessThan(0.02);
    expect(Math.abs(inCold - 1.9)).toBeLessThan(0.03);
    expect(highestKWh(adjusted(heating, temperaturesOf(20)))).toBeCloseTo(0, 6);
  });

  it('moves the days to the scaled mean, and leaves a day without a measured temperature as it was', () => {
    expect(highestKWh(adjusted(heating, temperaturesOf(-6)))).toBeCloseTo(1.6, 6);
    const partly = temperaturesOf(8);
    const coldDay = dateKeyOf(9);
    expect(temperatureOf(9)).toBe(0);
    const source = adjusted(heating, {
      ...partly, observedMeanC: (dateKey) => (dateKey === coldDay ? undefined : partly.observedMeanC(dateKey)),
    });
    expect(highestKWh(source)).toBeCloseTo(1, 6);
  });

  it.each([
    ['uses the same whatever the temperature', historyOf(27, () => 0.6)],
    // Its days fit a line that rises a little in cold weather, by chance.
    ['varies from day to day for other reasons', historyOf(27, (daysAgo) => (
      0.6 + 0.3 * Math.sin(daysAgo * 2.4) - 0.01 * temperatureOf(daysAgo)
    ))],
    ['uses more in warm weather', historyOf(27, (daysAgo) => 0.2 + 0.1 * temperatureOf(daysAgo))],
    ['has fewer complete days than a fit needs', historyOf(18, (daysAgo) => 1 - 0.1 * temperatureOf(daysAgo))],
  ])('keeps the history of a device that %s', (_case, hours) => {
    const plain = hourKWh(adjusted(hours, undefined));
    expect(plain).toBeGreaterThan(0);
    expect(hourKWh(adjusted(hours, temperaturesOf(-6)))).toBeCloseTo(plain ?? NaN, 12);
    expect(highestKWh(adjusted(hours, temperaturesOf(-6)))).toBe(highestKWh(adjusted(hours, undefined)));
  });

  it('keeps the history without collected temperatures and for a day without an expected one', () => {
    expect(hourKWh(adjusted(heating, undefined))).toBeCloseTo(0.6, 12);
    expect(hourKWh(adjusted(heating, temperaturesOf(undefined)))).toBeCloseTo(0.6, 12);
    expect(highestKWh(adjusted(heating, temperaturesOf(undefined)))).toBeCloseTo(1, 12);
  });

  it('passes on a missing history, and asks for temperatures again until they are collected', () => {
    let collecting = false;
    const read = vi.fn(() => (collecting ? temperaturesOf(-6) : undefined));
    const source = new TemperatureAdjustedHourlyEnergy(new DeviceHourlyEnergyHistory({
      getState: () => ({ deviceBuckets: { heater: heating } }), getHistoryRevision: () => 0, isHistoryRead: () => true,
    }, () => 'UTC'), { read });
    expect(source.read('other', NOW)).toEqual({ kind: 'insufficient_history' });
    expect(hourKWh(source)).toBeCloseTo(0.6, 12);
    collecting = true;
    expect(hourKWh(source)).toBeCloseTo(1.6, 6);
    // Fitted once for the hour.
    const calls = read.mock.calls.length;
    expect(source.read('heater', NOW + 60_000)).toBe(source.read('heater', NOW));
    expect(read).toHaveBeenCalledTimes(calls);
  });
});
