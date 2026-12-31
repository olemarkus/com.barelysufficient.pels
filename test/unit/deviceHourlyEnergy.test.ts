import { describe, expect, it } from 'vitest';
import {
  DeviceHourlyEnergyHistory, MIN_OBSERVED_HOURS_PER_LOCAL_HOUR, memoizedLocalCalendar, resolveDeviceHourlyEnergy,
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
    const read = resolveDeviceHourlyEnergy(hours, memoizedLocalCalendar('UTC'), NOW);
    if (read.kind === 'insufficient_history') throw new Error('Expected learned history');
    expect(read.hourAt(MIDNIGHT + DAY_MS + HOUR_MS)).toEqual({ meanKWh: 7, observedHours: 14 });
    expect(read.hourAt(MIDNIGHT + DAY_MS + 2.5 * HOUR_MS)).toEqual({ meanKWh: 6.5, observedHours: 14 });
    expect(read.hourAt(MIDNIGHT + DAY_MS + 5 * HOUR_MS)).toEqual({ meanKWh: 0, observedHours: 14 });
  });

  it('keeps the highest of each learned hour and the days it was measured on', () => {
    const hours = history(14, (hour) => (hour === 1 ? 2 : 0));
    hours[new Date(MIDNIGHT - 3 * DAY_MS + HOUR_MS).toISOString()] = 6;
    const read = resolveDeviceHourlyEnergy(hours, memoizedLocalCalendar('UTC'), NOW);
    if (read.kind === 'insufficient_history') throw new Error('Expected learned history');
    const at = MIDNIGHT + DAY_MS + 1.5 * HOUR_MS;
    expect(read.highestKWhAt(at)).toBe(6);
    expect(read.highestKWhAt(at + HOUR_MS)).toBe(0);
    expect(read.measuredHoursAt(at)).toHaveLength(14);
    expect(read.measuredHoursAt(at).filter(({ kWh }) => kWh === 6)).toEqual([{ dateKey: '2026-10-24', kWh: 6 }]);
  });

  it('names hours by the home time zone', () => {
    const end = Date.parse('2026-11-30T00:00:00Z');
    const read = resolveDeviceHourlyEnergy(history(14, (hour) => (hour === 1 ? 3 : 0), end), memoizedLocalCalendar('Europe/Oslo'), end);
    if (read.kind === 'insufficient_history') throw new Error('Expected learned history');
    // 01:00 UTC is 02:00 in Oslo in winter.
    expect(read.hourAt(Date.parse('2026-12-01T01:00:00Z'))).toEqual({ meanKWh: 3, observedHours: 14 });
    expect(read.hourAt(Date.parse('2026-12-01T02:00:00Z'))).toEqual({ meanKWh: 0, observedHours: 14 });
  });

  it('has too little history until a local hour has been seen on enough days', () => {
    expect(resolveDeviceHourlyEnergy(history(MIN_OBSERVED_HOURS_PER_LOCAL_HOUR - 1, () => 1), memoizedLocalCalendar('UTC'), NOW))
      .toEqual({ kind: 'insufficient_history' });
    expect(resolveDeviceHourlyEnergy(undefined, memoizedLocalCalendar('UTC'), NOW)).toEqual({ kind: 'insufficient_history' });
    expect(resolveDeviceHourlyEnergy(history(MIN_OBSERVED_HOURS_PER_LOCAL_HOUR, () => 1), memoizedLocalCalendar('UTC'), NOW).kind)
      .toBe('learned_day');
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
    const read = resolveDeviceHourlyEnergy(hours, memoizedLocalCalendar('UTC'), NOW);
    if (read.kind !== 'learned_hours') throw new Error('Expected learned hours');
    expect(read.hourAt(MIDNIGHT + DAY_MS + 12 * HOUR_MS)).toEqual({ meanKWh: 0, observedHours: 7 });
    expect(read.hourAt(MIDNIGHT + DAY_MS + 13 * HOUR_MS)).toBeUndefined();
    expect(read.highestKWhAt(MIDNIGHT + DAY_MS + 12 * HOUR_MS)).toBe(0);
    expect(read.highestKWhAt(MIDNIGHT + DAY_MS + 13 * HOUR_MS)).toBeUndefined();
    expect(read.measuredHoursAt(MIDNIGHT + DAY_MS + 13 * HOUR_MS)).toEqual([]);
  });

  it('learns a day once every local hour has enough history, and what today has drawn so far', () => {
    // Ten days of 0.5 kWh an hour, and 2 kWh at 10:00 and 11:00 today.
    const hours = {
      ...history(10, () => 0.5),
      [new Date(MIDNIGHT + 10 * HOUR_MS).toISOString()]: 2,
      [new Date(MIDNIGHT + 11 * HOUR_MS).toISOString()]: 2,
      // The hour still running does not count.
      [new Date(MIDNIGHT + 12 * HOUR_MS).toISOString()]: 9,
    };
    const read = resolveDeviceHourlyEnergy(hours, memoizedLocalCalendar('UTC'), NOW);
    if (read.kind !== 'learned_day') throw new Error('Expected a learned day');
    expect(read.day.expectedKWh(MIDNIGHT)).toBeCloseTo(24 * 0.5 + 2 * (2 - 0.5) / 11, 12);
    expect(read.day.todayKWh).toBe(4);
    // One local hour short of history leaves the day unlearned, the hours still learned.
    delete hours[new Date(MIDNIGHT - 4 * DAY_MS + 5 * HOUR_MS).toISOString()];
    delete hours[new Date(MIDNIGHT - 5 * DAY_MS + 5 * HOUR_MS).toISOString()];
    delete hours[new Date(MIDNIGHT - 6 * DAY_MS + 5 * HOUR_MS).toISOString()];
    delete hours[new Date(MIDNIGHT - 7 * DAY_MS + 5 * HOUR_MS).toISOString()];
    const short = resolveDeviceHourlyEnergy(hours, memoizedLocalCalendar('UTC'), NOW);
    if (short.kind !== 'learned_hours') throw new Error('Expected learned hours only');
    expect(short.hourAt(MIDNIGHT + DAY_MS + 6 * HOUR_MS)).toEqual({ meanKWh: 0.5, observedHours: 10 });
  });

  it('names the complete local days behind the means, a clock change included', () => {
    // Oslo left summer time on 25 October: that day has 25 hours.
    const end = Date.parse('2026-10-27T12:00:00Z');
    const hours = history(9, () => 1, end);
    delete hours['2026-10-22T10:00:00.000Z'];
    const read = resolveDeviceHourlyEnergy(hours, memoizedLocalCalendar('Europe/Oslo'), end);
    if (read.kind !== 'learned_day') throw new Error('Expected a learned day');
    // The 18th is cut by the window, the 22nd misses an hour and the 27th is still running.
    expect(read.meteredDays).toEqual([
      { dateKey: '2026-10-19', kWh: 24 }, { dateKey: '2026-10-20', kWh: 24 }, { dateKey: '2026-10-21', kWh: 24 },
      { dateKey: '2026-10-23', kWh: 24 }, { dateKey: '2026-10-24', kWh: 24 }, { dateKey: '2026-10-25', kWh: 25 },
      { dateKey: '2026-10-26', kWh: 24 },
    ]);
  });

  it('starts a day at local midnight', () => {
    const end = Date.parse('2026-11-30T00:00:00Z');
    const source = new DeviceHourlyEnergyHistory({
      getState: () => ({ deviceBuckets: { tank: history(14, () => 1, end) } }),
      getHistoryRevision: () => 0, isHistoryRead: () => true,
    }, () => 'Europe/Oslo');
    const read = source.read('tank', end);
    if (read.kind !== 'learned_day') throw new Error('Expected a learned day');
    // Midnight in Oslo is 23:00 UTC in winter, and 22:00 UTC in summer.
    expect(source.dayStartAt(Date.parse('2026-12-01T22:30:00Z'))).toBe(Date.parse('2026-11-30T23:00:00Z'));
    expect(source.dayStartAt(Date.parse('2026-12-01T23:00:00Z'))).toBe(Date.parse('2026-12-01T23:00:00Z'));
    expect(source.dayStartAt(Date.parse('2026-10-25T12:00:00Z'))).toBe(Date.parse('2026-10-24T22:00:00Z'));
    // 23:00 UTC on the 29th has started the 30th in Oslo.
    expect(read.day.todayKWh).toBe(1);
  });

  it('counts today from the local day the hour containing now starts in', () => {
    // India is UTC+5:30: its midnight falls at 18:30 UTC, in the middle of an hour.
    const now = Date.parse('2026-11-30T18:40:00Z');
    const read = resolveDeviceHourlyEnergy(
      history(14, () => 1, Date.parse('2026-11-30T18:00:00Z')), memoizedLocalCalendar('Asia/Kolkata'), now,
    );
    if (read.kind !== 'learned_day') throw new Error('Expected a learned day');
    // The hour from 18:00 UTC starts on the 30th in India, which began at 18:30 UTC on the 29th:
    // its complete hours run from 19:00 UTC on the 29th to 18:00 UTC on the 30th.
    expect(read.day.todayKWh).toBe(23);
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
    expect(source.read('car', NOW).kind).toBe('learned_day');
    state = {};
    expect(source.read('car', NOW).kind).toBe('learned_day');
    revision += 1;
    expect(source.read('car', NOW)).toEqual({ kind: 'insufficient_history' });
  });
});
