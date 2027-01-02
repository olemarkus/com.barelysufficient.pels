/**
 * The `battery_control_devices` setting: one key, one runtime reader.
 *
 * The owner's Managed choice per home battery. A battery is managed once the
 * owner turns it on, like any other device: an explicit `true`. An absent
 * entry, an absent key and `false` all mean Managed is off. The parse is
 * shared with the settings UI's Managed toggle
 * (`packages/shared-domain/src/settings/batteryControlDevices.ts`).
 *
 * The reader owns absence, which only the runtime can tell apart through
 * `getKeys()`:
 *
 * - key not listed: never written, so no battery is on;
 * - key listed and parsed: the owner's map;
 * - key list unreadable, or a listed value that does not parse:
 *   `unavailable`. Not an answer about the owner's wish.
 *
 * ## Installs from before the choice was explicit
 *
 * A battery used to be managed unless turned off, so an older install holds no
 * entry for the batteries it manages. `BATTERY_MANAGED_CHOICES_SETTLED` marks
 * an install whose choices are explicit. A new install sets it at its first
 * boot (`noteInstallAtBoot`). An older one gets `true` stored for each battery
 * without an entry, and the marker at the first full device list that proves
 * which devices Homey has and could be read whole (`settleExistingBatteries`).
 * Until then a battery PELS holds a claim record for reads as managed, so
 * nothing hands it back while the list is on its way.
 */
import type { SettingsPort } from '../ports/homeyRuntime';
import type { HomeBatteryDevicesRead } from '../ports/homeBatteryDevices';
import type { HomeyDeviceList } from '../ports/homeyDeviceList';
import type { BatteryManagedRead } from '../ports/batteryControlOwner';
import {
  isBatteryControlEnabled,
  parseBatteryControlDevices,
  type BatteryControlDevices,
} from '../../packages/shared-domain/src/settings/batteryControlDevices';
import { getLogger } from '../logging/logger';
import { normalizeError } from '../utils/errorUtils';
import { readSettingsKeyList, type InstallAtBoot } from '../utils/settingsKeyList';
import { BATTERY_CONTROL_DEVICES, BATTERY_MANAGED_CHOICES_SETTLED } from '../utils/settingsKeys';
import { listClaimedDeviceIds } from './batteryClaimStore';

const logger = getLogger('battery');

export type BatteryControlDevicesRead =
  | { status: 'resolved'; devices: BatteryControlDevices }
  | { status: 'unavailable' };

const NEVER_WRITTEN: BatteryControlDevices = {};

const withManaged = (devices: BatteryControlDevices, deviceIds: Iterable<string>): BatteryControlDevices => ({
  ...Object.fromEntries([...deviceIds].map((deviceId) => [deviceId, true])),
  ...devices,
});

/**
 * Whether every stored choice is the owner's own. Until then a battery without
 * an entry is about to be stored as managed (`keepExistingBatteries`).
 */
export const areManagedChoicesSettled = (settings: Pick<SettingsPort, 'getKeys'>): boolean => {
  const keyList = readSettingsKeyList(settings);
  return keyList.status === 'resolved' && keyList.keys.includes(BATTERY_MANAGED_CHOICES_SETTLED);
};

const readStoredMap = (settings: SettingsPort, keys: readonly string[]): BatteryControlDevicesRead => {
  if (!keys.includes(BATTERY_CONTROL_DEVICES)) return { status: 'resolved', devices: NEVER_WRITTEN };
  try {
    const devices = parseBatteryControlDevices(settings.get(BATTERY_CONTROL_DEVICES));
    return devices === null ? { status: 'unavailable' } : { status: 'resolved', devices };
  } catch {
    return { status: 'unavailable' };
  }
};

export const readBatteryControlSettings = (settings: SettingsPort): BatteryControlDevicesRead => {
  const keyList = readSettingsKeyList(settings);
  if (keyList.status !== 'resolved') return keyList;
  const stored = readStoredMap(settings, keyList.keys);
  if (stored.status !== 'resolved' || keyList.keys.includes(BATTERY_MANAGED_CHOICES_SETTLED)) return stored;
  return { status: 'resolved', devices: withManaged(stored.devices, listClaimedDeviceIds(keyList.keys)) };
};

/**
 * The owner's Managed map as the runtime holds it, and the one Managed answer
 * for a home battery (`BatteryManagedRead`). Constructed at app start, before
 * the battery control owner exists, so the first device parse already reads
 * it; the owner delegates to it once it does.
 *
 * Fail closed, without forgetting: until the setting first reads cleanly every
 * battery reads unmanaged, and a later read that fails keeps the last map that
 * read cleanly. A transient settings miss must not turn a held battery
 * unmanaged and drop it out of the plan while PELS still holds it.
 */
export class BatteryManagedSettings implements BatteryManagedRead {
  private last: BatteryControlDevicesRead = { status: 'unavailable' };

  constructor(private readonly settings: SettingsPort) {}

  /** A new install has no batteries to keep: every choice it stores is the owner's. */
  noteInstallAtBoot(install: InstallAtBoot): void {
    if (install === 'existing') return;
    try {
      this.settings.set(BATTERY_MANAGED_CHOICES_SETTLED, true);
    } catch (error) {
      logger.warn({ event: 'battery_managed_choices_settle_failed', install, err: normalizeError(error) });
    }
  }

  /**
   * Store Managed on for each battery of an older install that has no entry,
   * when the device layer first knows the home's batteries. That first list can
   * lack some, so the choices stay open (`settleExistingBatteries`).
   */
  keepExistingBatteries(batteries: HomeBatteryDevicesRead): void {
    if (batteries.status === 'resolved') this.storeExisting(batteries.deviceIds, false);
  }

  /**
   * The same for a list that proves which devices Homey has, and the end of it
   * once every device on the list could be read: no battery is missed then, and
   * one added later is its owner's choice.
   */
  settleExistingBatteries(list: HomeyDeviceList): void {
    this.storeExisting(list.batteryIds, list.everyDeviceRead);
  }

  /** The map is written before the marker, so a failure in between repeats at the next list. */
  private storeExisting(deviceIds: ReadonlySet<string>, settle: boolean): void {
    const keyList = readSettingsKeyList(this.settings);
    if (keyList.status !== 'resolved' || keyList.keys.includes(BATTERY_MANAGED_CHOICES_SETTLED)) return;
    const stored = readStoredMap(this.settings, keyList.keys);
    if (stored.status !== 'resolved') return;
    const devices = withManaged(stored.devices, [...listClaimedDeviceIds(keyList.keys), ...deviceIds]);
    const added = Object.keys(devices).filter((deviceId) => !Object.hasOwn(stored.devices, deviceId));
    if (added.length === 0 && !settle) return;
    try {
      if (added.length > 0) this.settings.set(BATTERY_CONTROL_DEVICES, devices);
      if (settle) this.settings.set(BATTERY_MANAGED_CHOICES_SETTLED, true);
      this.reload();
      logger.info({ event: 'battery_managed_choices_kept', deviceIds: added, settled: settle });
    } catch (error) {
      logger.warn({ event: 'battery_managed_choices_settle_failed', install: 'existing', err: normalizeError(error) });
    }
  }

  /**
   * Re-read the setting. Answers this read; a failed one leaves the held map
   * as it was.
   */
  reload(): BatteryControlDevicesRead {
    const read = readBatteryControlSettings(this.settings);
    if (read.status === 'resolved') this.last = read;
    return read;
  }

  /** The stored setting as it reads now, leaving the held map untouched. */
  readStored(): BatteryControlDevicesRead {
    return readBatteryControlSettings(this.settings);
  }

  setManaged(deviceId: string, enabled: boolean): void {
    const control = this.reload();
    if (control.status !== 'resolved') throw new Error('Battery control settings could not be read. Try again.');
    this.settings.set(BATTERY_CONTROL_DEVICES, { ...control.devices, [deviceId]: enabled });
  }

  /** The held map, read first if no read has resolved yet. */
  read(): BatteryControlDevicesRead {
    return this.last.status === 'resolved' ? this.last : this.reload();
  }

  isManaged(deviceId: string): boolean {
    const read = this.read();
    return read.status === 'resolved' && isBatteryControlEnabled(read.devices, deviceId);
  }
}
