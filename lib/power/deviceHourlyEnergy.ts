import {
  getDateKeyInTimeZone, getDateKeyStartMs, getZonedParts, type Hour,
} from '../../packages/shared-domain/src/utils/dateUtils';
import type {
  DeviceHourlyEnergyRead, DeviceHourlyEnergySource, LearnedHourEnergy, LearnedHours, MeteredDayEnergy,
} from '../ports/deviceHourlyEnergy';
import type { HomeTrackerPersistence } from './homeTrackerPersistence';
import { HOURLY_RETENTION_DAYS } from './tracker';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Hours a local hour of the day needs in the window before its mean stands for
 * the device: a week of that hour, so a weekly routine has had a chance to show.
 */
export const MIN_OBSERVED_HOURS_PER_LOCAL_HOUR = 7;

const UNAVAILABLE: DeviceHourlyEnergyRead = { kind: 'unavailable' };

const HOURS_PER_DAY = 24;

/** The home's local hours and days. */
export type LocalCalendar = {
  /** The local hour of the day a UTC hour starts in. */
  hourOf(hourStartMs: number): Hour;
  /** The start of the local day an instant falls in, ms. */
  dayStartAt(atMs: number): number;
  /** That day's `YYYY-MM-DD` key. */
  dateKeyAt(atMs: number): string;
};

/** Past the next local midnight from a day's start, also on a day of 23 hours. */
const NEXT_DAY_PROBE_MS = 25 * HOUR_MS;

/** The local days whose every hour has a reading, in time order. The day still running is never one. */
const meteredDaysOf = (
  days: ReadonlyMap<number, { kWh: number; hours: number }>, calendar: LocalCalendar,
): MeteredDayEnergy[] => [...days]
  .filter(([dayStartMs, { hours }]) => (
    hours * HOUR_MS >= calendar.dayStartAt(dayStartMs + NEXT_DAY_PROBE_MS) - dayStartMs
  ))
  .sort(([left], [right]) => left - right)
  .map(([dayStartMs, { kWh }]) => ({ dateKey: calendar.dateKeyAt(dayStartMs), kWh }));

/** Local hours and days in `timeZone`, each instant resolved once. */
export function memoizedLocalCalendar(timeZone: string): LocalCalendar {
  const hours = new Map<number, Hour>();
  const dateKeys = new Map<number, string>();
  const dateKeyAt = (atMs: number): string => {
    const known = dateKeys.get(atMs);
    if (known !== undefined) return known;
    const dateKey = getDateKeyInTimeZone(new Date(atMs), timeZone);
    dateKeys.set(atMs, dateKey);
    return dateKey;
  };
  return {
    hourOf: (hourStartMs) => {
      const known = hours.get(hourStartMs);
      if (known !== undefined) return known;
      const hour = getZonedParts(new Date(hourStartMs), timeZone).hour;
      hours.set(hourStartMs, hour);
      return hour;
    },
    // The date owner keeps each day's start.
    dayStartAt: (atMs) => getDateKeyStartMs(dateKeyAt(atMs), timeZone),
    dateKeyAt,
  };
}

const addHour = <Key>(sums: Map<Key, { kWh: number; hours: number }>, key: Key, kWh: number): void => {
  const sum = sums.get(key);
  sums.set(key, { kWh: (sum?.kWh ?? 0) + kWh, hours: (sum?.hours ?? 0) + 1 });
};

/** One local hour of the day on every day it was metered: the energy, and the day it belongs to, index for index. */
type HourSamples = { kWh: number[]; dateKeys: string[] };

const addSample = (samples: Map<Hour, HourSamples>, hour: Hour, dateKey: string, kWh: number): void => {
  const sampled = samples.get(hour);
  if (!sampled) {
    samples.set(hour, { kWh: [kWh], dateKeys: [dateKey] });
    return;
  }
  // The samples are this resolution's own, appended while walking the history once.
  /* eslint-disable functional/immutable-data */
  sampled.kWh.push(kWh);
  sampled.dateKeys.push(dateKey);
  /* eslint-enable functional/immutable-data */
};

/**
 * One device's mean energy per local hour of the day, from its hourly history
 * (`PowerTrackerState.deviceBuckets`: kWh keyed by UTC hour start). Only
 * complete hours inside the hourly retention window count. A key exists for
 * every hour the device was metered in, 0 kWh included, and none for an hour it
 * was not, so the mean is the device's expected draw while it is metered. Local
 * hours follow the time zone, so a DST day adds or drops one sample of an hour.
 * The highest of those samples is kept beside the mean, for a reserve that must
 * hold on a heavy day too.
 *
 * Its day is the sum of the local hours' means, so it needs every local hour to
 * have enough history by the same rule, and what the device drew in the complete
 * hours of the local day the current hour starts in.
 */
export function resolveDeviceHourlyEnergy(
  hours: Readonly<Record<string, number>> | undefined,
  calendar: LocalCalendar,
  nowMs: number,
): Exclude<DeviceHourlyEnergyRead, { kind: 'unavailable' }> {
  const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const windowStartMs = currentHourStartMs - HOURLY_RETENTION_DAYS * 24 * HOUR_MS;
  const todayStartMs = calendar.dayStartAt(currentHourStartMs);
  const samples = new Map<Hour, HourSamples>();
  const days = new Map<number, { kWh: number; hours: number }>();
  for (const [key, kWh] of Object.entries(hours ?? {})) {
    const startMs = Date.parse(key);
    if (!(startMs >= windowStartMs && startMs < currentHourStartMs)) continue;
    const used = Math.max(0, kWh);
    addSample(samples, calendar.hourOf(startMs), calendar.dateKeyAt(startMs), used);
    addHour(days, calendar.dayStartAt(startMs), used);
  }
  const learned = new Map<Hour, LearnedHourEnergy>();
  for (const [hour, { kWh }] of samples) {
    if (kWh.length < MIN_OBSERVED_HOURS_PER_LOCAL_HOUR) continue;
    learned.set(hour, {
      meanKWh: kWh.reduce((total, value) => total + value, 0) / kWh.length, observedHours: kWh.length,
    });
  }
  if (learned.size === 0) return { kind: 'insufficient_history' };
  // The UTC hour an instant falls in is named by the local hour it starts in,
  // as its history was, which matters only where the offset is not whole hours.
  const localHourAt = (atMs: number): Hour => calendar.hourOf(Math.floor(atMs / HOUR_MS) * HOUR_MS);
  const samplesAt = (atMs: number): HourSamples | undefined => {
    const hour = localHourAt(atMs);
    return learned.has(hour) ? samples.get(hour) : undefined;
  };
  const learnedHours: LearnedHours = {
    hourAt: (atMs) => learned.get(localHourAt(atMs)),
    highestKWhAt: (atMs) => {
      const sampled = samplesAt(atMs);
      return sampled && Math.max(...sampled.kWh);
    },
    measuredHoursAt: (atMs) => {
      const sampled = samplesAt(atMs);
      return sampled ? sampled.kWh.map((kWh, index) => ({ dateKey: sampled.dateKeys[index]!, kWh })) : [];
    },
    meteredDays: meteredDaysOf(days, calendar),
  };
  if (learned.size < HOURS_PER_DAY) return { kind: 'learned_hours', ...learnedHours };
  const meanDayKWh = [...learned.values()].reduce((total, { meanKWh }) => total + meanKWh, 0);
  return {
    kind: 'learned_day',
    ...learnedHours,
    day: { expectedKWh: () => meanDayKWh, todayKWh: days.get(todayStartMs)?.kWh ?? 0 },
  };
}

/**
 * The Main home's per-device hourly energy for forecasting. A result changes
 * only when an hour closes, the time zone changes or the history is replaced,
 * so each device's result is kept until then: at most one per device, and the
 * local hours and days they share are resolved once.
 */
export class DeviceHourlyEnergyHistory implements DeviceHourlyEnergySource {
  private cacheKey: string | undefined;
  private readonly cache = new Map<string, DeviceHourlyEnergyRead>();
  private calendar: { timeZone: string; calendar: LocalCalendar } | undefined;

  constructor(
    private readonly tracker: Pick<HomeTrackerPersistence, 'getState' | 'getHistoryRevision' | 'isHistoryRead'>,
    private readonly getTimeZone: () => string,
  ) {}

  read(deviceId: string, nowMs: number): DeviceHourlyEnergyRead {
    if (!this.tracker.isHistoryRead()) return UNAVAILABLE;
    const timeZone = this.getTimeZone();
    const key = `${Math.floor(nowMs / HOUR_MS)}|${timeZone}|${this.tracker.getHistoryRevision()}`;
    if (key !== this.cacheKey) {
      this.cache.clear();
      this.cacheKey = key;
      // A new hour also starts a new calendar, so its instants stay few.
      this.calendar = undefined;
    }
    const cached = this.cache.get(deviceId);
    if (cached !== undefined) return cached;
    const read = resolveDeviceHourlyEnergy(
      this.tracker.getState().deviceBuckets?.[deviceId], this.calendarIn(timeZone), nowMs,
    );
    this.cache.set(deviceId, read);
    return read;
  }

  dayStartAt(atMs: number): number {
    return this.calendarIn(this.getTimeZone()).dayStartAt(atMs);
  }

  dateKeyAt(atMs: number): string {
    return this.calendarIn(this.getTimeZone()).dateKeyAt(atMs);
  }

  private calendarIn(timeZone: string): LocalCalendar {
    if (this.calendar?.timeZone !== timeZone) this.calendar = { timeZone, calendar: memoizedLocalCalendar(timeZone) };
    return this.calendar.calendar;
  }
}
