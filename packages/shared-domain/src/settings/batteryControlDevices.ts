import { isUnknownRecord } from '../recordGuards';

/**
 * The parse of `battery_control_devices`, the owner's Managed choice per home
 * battery, shared by its two readers: the runtime owner
 * (`lib/battery/batteryControlSettings.ts`, which also owns absence through
 * `getKeys()`) and the settings UI's Managed toggle.
 *
 * `true`: the owner turned Managed on. Absent entry, absent key or `false`:
 * Managed is off, as for any other device.
 */

/** Per-battery Managed choice, keyed by device id. `true` = on; absent or `false` = off. */
export type BatteryControlDevices = Readonly<Record<string, boolean>>;

/**
 * Read policy: all or nothing, like every other per-device boolean map PELS
 * persists. A flat boolean has no partial state to repair, so a map with any
 * non-boolean entry is refused whole rather than sanitized: dropping one entry
 * would silently turn a managed battery off, and PELS would hand it back.
 * `null` is a rejected read, never an empty map.
 */
export const parseBatteryControlDevices = (value: unknown): BatteryControlDevices | null => {
  if (!isUnknownRecord(value)) return null;
  const entries = Object.entries(value);
  if (!entries.every((entry): entry is [string, boolean] => (
    entry[0].length > 0 && typeof entry[1] === 'boolean'
  ))) return null;
  return Object.fromEntries(entries);
};

/** Whether the owner has this battery managed: only once turned on. */
export const isBatteryControlEnabled = (devices: BatteryControlDevices, deviceId: string): boolean => (
  devices[deviceId] === true
);
