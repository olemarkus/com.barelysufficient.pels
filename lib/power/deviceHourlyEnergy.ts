import { getZonedParts, type Hour } from '../../packages/shared-domain/src/utils/dateUtils';
import type {
  DeviceHourlyEnergyRead, DeviceHourlyEnergySource, LearnedHourEnergy,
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

/** The local hour of the day a UTC hour starts in. */
export type LocalHourOf = (hourStartMs: number) => Hour;

/** Local hours in `timeZone`, each UTC hour resolved once. */
export function memoizedLocalHours(timeZone: string): LocalHourOf {
  const hours = new Map<number, Hour>();
  return (hourStartMs) => {
    const known = hours.get(hourStartMs);
    if (known !== undefined) return known;
    const hour = getZonedParts(new Date(hourStartMs), timeZone).hour;
    hours.set(hourStartMs, hour);
    return hour;
  };
}

/**
 * One device's mean energy per local hour of the day, from its hourly history
 * (`PowerTrackerState.deviceBuckets`: kWh keyed by UTC hour start). Only
 * complete hours inside the hourly retention window count. A key exists for
 * every hour the device was metered in, 0 kWh included, and none for an hour it
 * was not, so the mean is the device's expected draw while it is metered. Local
 * hours follow the time zone, so a DST day adds or drops one sample of an hour.
 */
export function resolveDeviceHourlyEnergy(
  hours: Readonly<Record<string, number>> | undefined,
  localHourOf: LocalHourOf,
  nowMs: number,
): Exclude<DeviceHourlyEnergyRead, { kind: 'unavailable' }> {
  const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const windowStartMs = currentHourStartMs - HOURLY_RETENTION_DAYS * 24 * HOUR_MS;
  const sums = new Map<Hour, { kWh: number; hours: number }>();
  for (const [key, kWh] of Object.entries(hours ?? {})) {
    const startMs = Date.parse(key);
    if (!(startMs >= windowStartMs && startMs < currentHourStartMs)) continue;
    const hour = localHourOf(startMs);
    const sum = sums.get(hour);
    sums.set(hour, { kWh: (sum?.kWh ?? 0) + Math.max(0, kWh), hours: (sum?.hours ?? 0) + 1 });
  }
  const learned = new Map<Hour, LearnedHourEnergy>();
  for (const [hour, sum] of sums) {
    if (sum.hours < MIN_OBSERVED_HOURS_PER_LOCAL_HOUR) continue;
    learned.set(hour, { meanKWh: sum.kWh / sum.hours, observedHours: sum.hours });
  }
  if (learned.size === 0) return { kind: 'insufficient_history' };
  // The UTC hour an instant falls in is named by the local hour it starts in,
  // as its history was, which matters only where the offset is not whole hours.
  return {
    kind: 'learned',
    hourAt: (atMs) => learned.get(localHourOf(Math.floor(atMs / HOUR_MS) * HOUR_MS)),
  };
}

/**
 * The Main home's per-device hourly energy for forecasting. A result changes
 * only when an hour closes, the time zone changes or the history is replaced,
 * so each device's result is kept until then: at most one per device, and the
 * local hours they share are resolved once.
 */
export class DeviceHourlyEnergyHistory implements DeviceHourlyEnergySource {
  private cacheKey: string | undefined;
  private readonly cache = new Map<string, DeviceHourlyEnergyRead>();
  private localHourOf: LocalHourOf | undefined;

  constructor(
    private readonly tracker: Pick<HomeTrackerPersistence, 'getState' | 'getHistoryRevision' | 'isHistoryRead'>,
    private readonly getTimeZone: () => string,
  ) {}

  read(deviceId: string, nowMs: number): DeviceHourlyEnergyRead {
    if (!this.tracker.isHistoryRead()) return UNAVAILABLE;
    const timeZone = this.getTimeZone();
    const key = `${Math.floor(nowMs / HOUR_MS)}|${timeZone}|${this.tracker.getHistoryRevision()}`;
    if (key !== this.cacheKey || this.localHourOf === undefined) {
      this.cache.clear();
      this.cacheKey = key;
      this.localHourOf = memoizedLocalHours(timeZone);
    }
    const cached = this.cache.get(deviceId);
    if (cached !== undefined) return cached;
    const read = resolveDeviceHourlyEnergy(this.tracker.getState().deviceBuckets?.[deviceId], this.localHourOf, nowMs);
    this.cache.set(deviceId, read);
    return read;
  }
}
