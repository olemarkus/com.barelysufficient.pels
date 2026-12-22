import type { PowerTrackerState } from '../../packages/contracts/src/powerTrackerTypes';
import {
  getMonthStartInTimeZone,
  getZonedParts,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { DEFAULT_NORGESPRIS_HOURLY_USAGE_ESTIMATE_KWH } from './norwayPriceDefaults';

/**
 * What the home has used this month, and the steady hourly usage the
 * Norgespris cap is projected with: together they say which of the hours ahead
 * still fall inside the monthly cap.
 *
 * The hourly estimate is the month's own average: the month's usage so far
 * divided by the hours elapsed since the month began, both in the Homey time
 * zone. It is the same usage the cap counts, it moves slowly, and every home
 * with a meter has it from the first hour of the month. The tracker's
 * `hourlyAverages` profile is not used: it holds only hours older than the
 * tracker's hourly retention (about a month), so it is empty on a new install
 * and leaves out the weeks that best predict this month. The daily-budget
 * profile lives in a module price may not import, and `lib/loadForecast/`
 * forecasts managed devices, not the whole home. The instantaneous meter
 * reading is not an estimate of an hour's usage: near the hours where the
 * allowance runs out, every meter change moved the share of the current hour
 * inside the cap, and with it the hour's price level, on every plan build.
 *
 * `NorgesprisCapUsageHold` (`priceServiceNorway.ts`) holds this answer for the
 * hour, so every reader of the hour's prices gets the same one.
 */
export type NorgesprisCapUsage = {
  monthUsageKwh: number;
  hourlyUsageEstimateKwh: number;
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * The live power tracker these estimates read: the Main home's in-memory
 * state, handed in by the wiring layer as the typed value it already holds.
 * The price layer never reads it from persistence, and never re-validates it.
 */
export type PowerTrackerReadout = PowerTrackerState;
/** A price-only home provides prices independently of billed household usage. */
export type TariffPowerRead = PowerTrackerReadout | 'unmetered';

export const getCurrentMonthUsageKwh = (tracker: PowerTrackerReadout, timeZone: string, now: Date): number => {
  const monthStartMs = getMonthStartInTimeZone(now, timeZone);
  const { year, month } = getZonedParts(now, timeZone);
  const nextMonthProbe = new Date(Date.UTC(year, month, 15, 12, 0, 0));
  const monthEndMs = getMonthStartInTimeZone(nextMonthProbe, timeZone);
  const hasFiniteMonthEnd = Number.isFinite(monthEndMs);

  let usageKwh = 0;
  const dailyTotals = tracker.dailyTotals;
  const buckets = tracker.buckets;
  if (buckets && typeof buckets === 'object') {
    Object.entries(buckets as Record<string, unknown>).forEach(([isoHour, value]) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      const date = new Date(isoHour);
      const ts = date.getTime();
      if (!Number.isFinite(ts)) return;
      if (ts < monthStartMs) return;
      if (hasFiniteMonthEnd && ts >= monthEndMs) return;
      usageKwh += Math.max(0, value); // export hours can persist negative kWh; grid usage can't be negative
    });
  }

  // Daily totals are keyed by YYYY-MM-DD (Homey-local when the runtime can supply a
  // timezone to `aggregateAndPruneHistory`, otherwise legacy UTC). The conservative
  // "fully inside the month window" check works for both: a day-key whose UTC midnight
  // sits inside the local-month UTC window is unambiguously inside that local month.
  if (dailyTotals && typeof dailyTotals === 'object') {
    Object.entries(dailyTotals as Record<string, unknown>).forEach(([dateKey, value]) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      const dayStartUtcMs = Date.parse(`${dateKey}T00:00:00.000Z`);
      if (!Number.isFinite(dayStartUtcMs)) return;
      const dayEndUtcMs = dayStartUtcMs + 24 * 60 * 60 * 1000;
      const isFullyInsideMonth = dayStartUtcMs >= monthStartMs
        && (!hasFiniteMonthEnd || dayEndUtcMs <= monthEndMs);
      if (isFullyInsideMonth) {
        usageKwh += Math.max(0, value);
      }
    });
  }

  return usageKwh;
};

/** The month's average hourly usage so far; the default before the month has any. */
export const readNorgesprisCapUsage = (
  tracker: PowerTrackerReadout,
  timeZone: string,
  now: Date,
): NorgesprisCapUsage => {
  const monthUsageKwh = getCurrentMonthUsageKwh(tracker, timeZone, now);
  const elapsedHours = (now.getTime() - getMonthStartInTimeZone(now, timeZone)) / HOUR_MS;
  const hourlyUsageEstimateKwh = monthUsageKwh > 0 && Number.isFinite(elapsedHours)
    ? monthUsageKwh / Math.max(1, elapsedHours)
    : DEFAULT_NORGESPRIS_HOURLY_USAGE_ESTIMATE_KWH;
  return { monthUsageKwh, hourlyUsageEstimateKwh };
};

export function tariffPowerTracker(usesMeter: boolean, tracker: PowerTrackerReadout): TariffPowerRead {
  return usesMeter ? tracker : 'unmetered';
}
