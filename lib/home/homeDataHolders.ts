/**
 * Per-device settings the homes hold, as device-data holders
 * (`lib/ports/deviceDataHolder.ts`): the home a device is assigned to, and its
 * rank and target temperature in every mode of Main and of every meter area,
 * and what each area's meter has taught PELS about its devices.
 */
import { sanitizeModeDeviceTargets } from '../../packages/shared-domain/src/settings/modeDeviceTargets';
import { readModePriorityCatalog } from '../../packages/shared-domain/src/settings/modePriorities';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { SettingsPort } from '../ports/homeyRuntime';
import {
  createSettingsHolder, perDeviceMap, withoutEntries, type SettingsHolderShape,
} from '../utils/settingsHolder';
import {
  CAPACITY_PRIORITIES, DEVICE_HOME_ASSIGNMENTS, homeScopedSettingsKey, MAIN_HOME_ID, MODE_DEVICE_TARGETS, type HomeId,
} from '../utils/settingsKeys';
import { isPlausibleDeviceHomeAssignmentsBlob } from './homeConfig';
import { createHomesStore } from './homeRegistryStore';

/** A map from mode to per-device values. A mode left without devices is kept: the key names the mode. */
const perModeDeviceMap = (accepts: (raw: unknown) => boolean): SettingsHolderShape => ({
  accepts,
  deviceIds: (stored) => Object.values(stored).flatMap((entries) => (
    isUnknownRecord(entries) ? Object.keys(entries) : []
  )),
  without: (stored, ids) => {
    const next = Object.entries(stored).map(([mode, entries]) => [
      mode, isUnknownRecord(entries) ? withoutEntries(entries, (id) => ids.has(id)) : entries,
    ] as const);
    return next.every(([mode, entries]) => stored[mode] === entries) ? stored : Object.fromEntries(next);
  },
});

const modeRanks = perModeDeviceMap((raw) => readModePriorityCatalog(raw) !== null);
const modeTargets = perModeDeviceMap((raw) => sanitizeModeDeviceTargets(raw) !== null);

/** Every home with a catalog, or `null` while the meter areas cannot be read. */
const readHomeIds = (settings: SettingsPort): readonly HomeId[] | null => {
  const read = createHomesStore(settings).read();
  if (read.state === 'suspect') return null;
  return [MAIN_HOME_ID, ...(read.state === 'present' ? read.value.subHomes.map(({ homeId }) => homeId) : [])];
};

/** One mode-catalog key across all homes; with the areas unread none is cleared, Main included. */
const createModeCatalogHolder = (
  settings: SettingsPort, baseKey: string, shape: SettingsHolderShape, adopt: () => void,
): DeviceDataHolder => {
  const readHolders = (): readonly DeviceDataHolder[] | null => readHomeIds(settings)?.map((homeId) => (
    createSettingsHolder(settings, homeScopedSettingsKey(baseKey, homeId), shape, adopt)
  )) ?? null;
  return {
    name: baseKey,
    deviceIds: () => {
      const ids = readHolders()?.map((holder) => holder.deviceIds());
      return ids === undefined || ids.includes(null) ? null : ids.flatMap((held) => [...held ?? []]);
    },
    clear: (ids) => {
      const holders = readHolders();
      if (holders === null) return false;
      return holders.map((holder) => holder.clear(ids)).every((cleared) => cleared === true);
    },
  };
};

/**
 * @param adoptModeCatalogs Re-read every home's mode catalog. A catalog writes
 *   its ranks back from the copy it holds, so it takes each cleared map at once.
 */
export const createHomeDataHolders = (settings: SettingsPort, adoptModeCatalogs: () => void): DeviceDataHolder[] => [
  createModeCatalogHolder(settings, CAPACITY_PRIORITIES, modeRanks, adoptModeCatalogs),
  createModeCatalogHolder(settings, MODE_DEVICE_TARGETS, modeTargets, adoptModeCatalogs),
  createSettingsHolder(settings, DEVICE_HOME_ASSIGNMENTS, perDeviceMap(isPlausibleDeviceHomeAssignmentsBlob)),
];

/** A meter area's own holder, on its running control loop. */
type AreaWithProfiles = { homeId: HomeId; deviceProfiles: DeviceDataHolder };

/**
 * What every meter area has learned about its devices. The areas' own control
 * loops hold it, so an area without a running one cannot be read.
 */
export const createAreaProfilesHolder = (
  settings: SettingsPort, getAreas: () => { getLiveBundles(): readonly AreaWithProfiles[] } | undefined,
): DeviceDataHolder => {
  const readHolders = (): readonly (DeviceDataHolder | undefined)[] | null => {
    const running = new Map(getAreas()?.getLiveBundles().map((area) => [area.homeId, area.deviceProfiles]));
    return readHomeIds(settings)?.filter((homeId) => homeId !== MAIN_HOME_ID)
      .map((homeId) => running.get(homeId)) ?? null;
  };
  return {
    name: 'area_objective_profiles',
    deviceIds: () => {
      const ids = readHolders()?.map((holder) => holder?.deviceIds() ?? null) ?? null;
      return ids === null || ids.includes(null) ? null : ids.flatMap((held) => [...held ?? []]);
    },
    clear: async (ids) => {
      const cleared = await Promise.all((readHolders() ?? [undefined]).map((holder) => holder?.clear(ids) ?? false));
      return cleared.every(Boolean);
    },
  };
};
