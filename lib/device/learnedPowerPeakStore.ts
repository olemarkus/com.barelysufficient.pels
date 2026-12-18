/**
 * The learned measured peaks in the userdata database.
 *
 * Learned data lives there by ruling (`notes/settings-key-ownership.md`
 * § "Which store a key lives in"): one row per device, diffed, so a learned
 * peak rewrites that device's row and nothing else, and a write costs the
 * bytes written. That is why the peaks are written through as they change,
 * with no rate limit or shutdown flush: a settings write shipped the whole
 * settings object to Homey, this one ships one row.
 */
import { getLogger } from '../logging/logger';
import { createJsonRowTable, DROP_JSON_ROW } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';
import {
  exceedsLearnedPeakCeiling,
  parseLearnedPeakEntry,
  type LearnedPeak,
  type LearnedPeaksByDeviceId,
} from './devicePowerPeak';

const moduleLogger = getLogger('device/learned-power-peak-store');

/**
 * The peaks' rows: one per device, its peak as JSON. A row that does not read
 * as a peak is deleted as read (`lib/store/jsonRowTable.ts`).
 */
export type LearnedPowerPeakRepository = {
  /** What the store holds; no devices when it holds none. Throws only on I/O. */
  read(): LearnedPeaksByDeviceId;
  /** Persist `peaks`, touching only the devices that differ from what the store holds. */
  write(peaks: LearnedPeaksByDeviceId): void;
};

const acceptPeakRow = (value: unknown, deviceId: string): LearnedPeak | typeof DROP_JSON_ROW | undefined => {
  const peak = parseLearnedPeakEntry(value, deviceId);
  if (!peak || !exceedsLearnedPeakCeiling(peak)) return peak;
  moduleLogger.info({ event: 'device_power_peak_dropped', reason: 'above_plausible_ceiling', deviceId, kw: peak.kw });
  return DROP_JSON_ROW;
};

export const createLearnedPowerPeakRepository = (db: UserdataDatabase): LearnedPowerPeakRepository => {
  const devices = createJsonRowTable<LearnedPeak>(db, 'device_power_peaks', ['device_id', 'peak_json'], acceptPeakRow);
  return {
    read: () => Object.fromEntries(db.transaction(() => devices.read())),
    write: (peaks) => db.transaction(() => devices.write(new Map(Object.entries(peaks)))),
  };
};
