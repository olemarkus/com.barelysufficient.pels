import { describe, expect, it } from 'vitest';
import {
  DeviceHourlyEnergyHistory, MIN_OBSERVED_HOURS_PER_LOCAL_HOUR, memoizedLocalHours, resolveDeviceHourlyEnergy,
} from '../../lib/power/deviceHourlyEnergy';
import type { PowerTrackerState } from '../../lib/power/trackerTypes';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse('2026-10-27T12:20:00Z');
const MIDNIGHT = Date.parse('2026-10-27T00:00:00Z');

/** `days` days of history before `endMs`: `kWhAt(utcHour)` each hour. */
const history = (
  days: number, kWhAt: (utcHour: number) => number, endMs = MIDNIGHT,
): Record<string, number> => Object.fromEntries(
  Array.from({ length: days * 24 }, (_, index) => {
    const startMs = endMs - days * DAY_MS + index * HOUR_MS;
    return [new Date(startMs).toISOString(), kWhAt(new Date(startMs).getUTCHours())];
  }),
);

describe('device hourly energy', () => {
  it('learns the mean draw of each local hour over the observed days, zero hours included', () => {
    const hours = history(14, (hour) => (hour >= 1 && hour < 4 ? 7 : 0));
    // A half day at 02:00 gives one 0 kWh hour against thirteen of 7 kWh.
    hours[new Date(MIDNIGHT - 3 * DAY_MS + 2 * HOUR_MS).toISOString()] = 0;
    const read = resolveDeviceHourlyEnergy(hours, memoizedLocalHours('UTC'), NOW);
    if (read.kind !== 'learned') throw new Error('Expected learned history');
    expect(read.hourAt(MIDNIGHT + DAY_MS + HOUR_MS)).toEqual({ meanKWh: 7, observedHours: 14 });
    expect(read.hourAt(MIDNIGHT + DAY_MS + 2.5 * HOUR_MS)).toEqual({ meanKWh: 6.5, observedHours: 14 });
    expect(read.hourAt(MIDNIGHT + DAY_MS + 5 * HOUR_MS)).toEqual({ meanKWh: 0, observedHours: 14 });
  });

  it('names hours by the home time zone', () => {
    const end = Date.parse('2026-11-30T00:00:00Z');
    const read = resolveDeviceHourlyEnergy(history(14, (hour) => (hour === 1 ? 3 : 0), end), memoizedLocalHours('Europe/Oslo'), end);
    if (read.kind !== 'learned') throw new Error('Expected learned history');
    // 01:00 UTC is 02:00 in Oslo in winter.
    expect(read.hourAt(Date.parse('2026-12-01T01:00:00Z'))).toEqual({ meanKWh: 3, observedHours: 14 });
    expect(read.hourAt(Date.parse('2026-12-01T02:00:00Z'))).toEqual({ meanKWh: 0, observedHours: 14 });
  });

  it('has too little history until a local hour has been seen on enough days', () => {
    expect(resolveDeviceHourlyEnergy(history(MIN_OBSERVED_HOURS_PER_LOCAL_HOUR - 1, () => 1), memoizedLocalHours('UTC'), NOW))
      .toEqual({ kind: 'insufficient_history' });
    expect(resolveDeviceHourlyEnergy(undefined, memoizedLocalHours('UTC'), NOW)).toEqual({ kind: 'insufficient_history' });
    expect(resolveDeviceHourlyEnergy(history(MIN_OBSERVED_HOURS_PER_LOCAL_HOUR, () => 1), memoizedLocalHours('UTC'), NOW).kind)
      .toBe('learned');
  });

  it('counts only complete hours inside the retention window, and leaves a short hour unanswered', () => {
    const hours = {
      ...history(8, (hour) => (hour === 12 ? 0 : 1)),
      // The hour still running and an hour beyond retention never count.
      [new Date(MIDNIGHT + 12 * HOUR_MS).toISOString()]: 50,
      [new Date(MIDNIGHT - 40 * DAY_MS + 12 * HOUR_MS).toISOString()]: 50,
    };
    // Seven days of 12:00 left after removing one.
    delete hours[new Date(MIDNIGHT - DAY_MS + 12 * HOUR_MS).toISOString()];
    delete hours[new Date(MIDNIGHT - 2 * DAY_MS + 13 * HOUR_MS).toISOString()];
    delete hours[new Date(MIDNIGHT - 3 * DAY_MS + 13 * HOUR_MS).toISOString()];
    const read = resolveDeviceHourlyEnergy(hours, memoizedLocalHours('UTC'), NOW);
    if (read.kind !== 'learned') throw new Error('Expected learned history');
    expect(read.hourAt(MIDNIGHT + DAY_MS + 12 * HOUR_MS)).toEqual({ meanKWh: 0, observedHours: 7 });
    expect(read.hourAt(MIDNIGHT + DAY_MS + 13 * HOUR_MS)).toBeUndefined();
  });

  it('is unavailable until the stored history has been read, and follows a replaced history', () => {
    let historyRead = false;
    let revision = 0;
    let state: PowerTrackerState = { deviceBuckets: { car: history(14, () => 2) } };
    const source = new DeviceHourlyEnergyHistory({
      getState: () => state, getHistoryRevision: () => revision, isHistoryRead: () => historyRead,
    }, () => 'UTC');
    expect(source.read('car', NOW)).toEqual({ kind: 'unavailable' });
    historyRead = true;
    expect(source.read('car', NOW).kind).toBe('learned');
    state = {};
    expect(source.read('car', NOW).kind).toBe('learned');
    revision += 1;
    expect(source.read('car', NOW)).toEqual({ kind: 'insufficient_history' });
  });
});
