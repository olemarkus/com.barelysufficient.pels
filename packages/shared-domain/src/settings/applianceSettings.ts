/**
 * The appliance settings: one key, one reader. The settings UI writes it; the
 * runtime appliance owner (`lib/appliance/`) reads it. See
 * `notes/appliance-programs.md` and `notes/settings-key-ownership.md`.
 *
 * Browser-safe: no Homey SDK types, no runtime imports.
 */
import { isUnknownRecord } from '../recordGuards';
import { isLastResortMaximumW } from './lastResortDevices';

export const APPLIANCE_SETTINGS = 'appliance_settings';

/** A time of day, `"HH:MM"` on the 24-hour clock, in the home's time zone. */
export type ApplianceTimeOfDay = string;

/**
 * One appliance's settings.
 * - `enabled`: PELS starts the appliance's program when the owner offers a
 *   remote start at the machine.
 * - `readyBy`: when a run armed at the machine should be done, its next
 *   occurrence. A change moves a run still waiting for its start.
 * - `pauseEnabled`: PELS may pause the program as a last resort (only on an
 *   appliance whose app offers pause and resume).
 * - `maximumW`: the most the appliance draws, in whole watts, with the bounds
 *   of a last-resort device's Maximum power. PELS assumes it may draw this
 *   for the whole run, and starts or resumes it only when there is room for
 *   it. Absent: PELS checks no room for it.
 */
export type ApplianceSettings = {
  enabled: boolean;
  readyBy: ApplianceTimeOfDay;
  pauseEnabled: boolean;
  maximumW?: number;
};

export type ApplianceSettingsMap = Readonly<Record<string, ApplianceSettings>>;

export const DEFAULT_APPLIANCE_SETTINGS: ApplianceSettings = { enabled: false, readyBy: '07:00', pauseEnabled: false };

const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/u;

export const isApplianceTimeOfDay = (value: unknown): value is ApplianceTimeOfDay => (
  typeof value === 'string' && TIME_OF_DAY.test(value)
);

/** Minutes after midnight of a valid `"HH:MM"`. */
export function applianceTimeOfDayMinutes(value: ApplianceTimeOfDay): number {
  const match = TIME_OF_DAY.exec(value);
  if (!match) throw new Error(`Not a time of day: ${value}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Read policy, sanitize and keep: a field that is missing or bad reads as its
 * default, so one bad field never drops an appliance the owner set up. Fields
 * the reader does not know, such as ones an earlier version wrote, are left out.
 */
export function readApplianceSettingsEntry(raw: unknown): ApplianceSettings {
  const entry = isUnknownRecord(raw) ? raw : {};
  return {
    enabled: entry.enabled === true,
    readyBy: isApplianceTimeOfDay(entry.readyBy) ? entry.readyBy : DEFAULT_APPLIANCE_SETTINGS.readyBy,
    pauseEnabled: entry.pauseEnabled === true,
    ...(isLastResortMaximumW(entry.maximumW) ? { maximumW: entry.maximumW } : {}),
  };
}

/** The whole key; anything but an object reads as no appliance set up. */
export function readApplianceSettings(raw: unknown): ApplianceSettingsMap {
  if (!isUnknownRecord(raw)) return {};
  return Object.fromEntries(Object.entries(raw).map(([id, entry]) => [id, readApplianceSettingsEntry(entry)]));
}

/** Write policy: refuse anything the reader would have to repair. */
export function isWritableApplianceSettings(value: unknown): value is ApplianceSettingsMap {
  if (!isUnknownRecord(value)) return false;
  return Object.values(value).every((entry) => (
    isUnknownRecord(entry)
    && typeof entry.enabled === 'boolean'
    && typeof entry.pauseEnabled === 'boolean'
    && isApplianceTimeOfDay(entry.readyBy)
    && (Object.keys(entry).length === 3 || (Object.keys(entry).length === 4 && isLastResortMaximumW(entry.maximumW)))
  ));
}
