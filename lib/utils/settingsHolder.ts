/**
 * Clearing a device out of a settings key: the one read, filter and write that
 * every settings-held map shares, given the key and its owner's own reader.
 *
 * The stored value is filtered, never a normalized copy, so the entries of
 * other devices are written back exactly as they were read. A value the owner's
 * reader does not accept is left untouched. A key that ends up empty is written
 * as an empty map: an absent key would let a stale page copy restore entries.
 */
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { SettingsPort } from '../ports/homeyRuntime';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { isAbsentSetting } from './settingsKeyList';

type StoredMap = Readonly<Record<string, unknown>>;

/** How a settings value names devices. */
export type SettingsHolderShape = {
  /** The owner's reader: whether it takes this value. */
  accepts(raw: unknown): boolean;
  deviceIds(stored: StoredMap): Iterable<string>;
  /** `stored` without the devices, or `stored` itself when it names none of them. */
  without(stored: StoredMap, ids: ReadonlySet<string>): StoredMap;
};

export type SettingsHolderPort = Pick<SettingsPort, 'get' | 'getKeys' | 'set'>;

/** Drop the entries of `map` whose key `holds` answers; `map` itself when none does. */
export const withoutEntries = <T>(
  map: Readonly<Record<string, T>>, holds: (key: string) => boolean,
): Readonly<Record<string, T>> => {
  const kept = Object.entries(map).filter(([key]) => !holds(key));
  return kept.length === Object.keys(map).length ? map : Object.fromEntries(kept);
};

/** A map keyed by device id. */
export const perDeviceMap = (accepts: (raw: unknown) => boolean): SettingsHolderShape => ({
  accepts,
  deviceIds: (stored) => Object.keys(stored).map((id) => id.trim()),
  without: (stored, ids) => withoutEntries(stored, (id) => ids.has(id.trim())),
});

type StoredRead =
  | { state: 'absent' }
  | { state: 'unavailable' }
  | { state: 'present'; map: StoredMap; asText: boolean };

const readStored = (settings: SettingsHolderPort, key: string, shape: SettingsHolderShape): StoredRead => {
  try {
    const raw = settings.get(key);
    if (isAbsentSetting(settings, key, raw)) return { state: 'absent' };
    if (!shape.accepts(raw)) return { state: 'unavailable' };
    const asText = typeof raw === 'string';
    const map: unknown = asText ? JSON.parse(raw) : raw;
    return isUnknownRecord(map) ? { state: 'present', map, asText } : { state: 'unavailable' };
  } catch {
    return { state: 'unavailable' };
  }
};

/**
 * The settings key `key` as a device-data holder.
 *
 * @param adopt Run after a write, for an owner that holds the map in memory.
 */
export const createSettingsHolder = (
  settings: SettingsHolderPort, key: string, shape: SettingsHolderShape, adopt?: () => void,
): DeviceDataHolder => ({
  name: key,
  deviceIds: () => {
    const stored = readStored(settings, key, shape);
    if (stored.state === 'unavailable') return null;
    return stored.state === 'absent' ? [] : shape.deviceIds(stored.map);
  },
  clear: (ids) => {
    const stored = readStored(settings, key, shape);
    if (stored.state === 'absent') return true;
    if (stored.state === 'unavailable') return false;
    const next = shape.without(stored.map, ids);
    if (next === stored.map) return true;
    settings.set(key, stored.asText ? JSON.stringify(next) : next);
    adopt?.();
    return true;
  },
});
