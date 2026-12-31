/**
 * The per-device settings `DeviceControlSettings` reads, as device-data holders
 * (`lib/ports/deviceDataHolder.ts`): each map with the reader that accepts it.
 */
import { CHARGING_PHASE_SETTINGS_KEY, isChargingPhaseSettingsMap }
  from '../../packages/shared-domain/src/settings/chargingPhases';
import { readDeviceBinarySwitches } from '../../packages/shared-domain/src/settings/deviceBinarySwitches';
import { isDevicePhaseConnectionMap } from '../../packages/shared-domain/src/settings/devicePhaseConnections';
import { isDevicePowerControlModes } from '../../packages/shared-domain/src/settings/devicePowerControlModes';
import { readDevicePowerSources } from '../../packages/shared-domain/src/settings/devicePowerSources';
import { isDeviceStartPolicyMap } from '../../packages/shared-domain/src/settings/deviceStartPolicy';
import { readDeviceTemperatureSources } from '../../packages/shared-domain/src/settings/deviceTemperatureSources';
import { isEvChargingCurrentLimitsMap } from '../../packages/shared-domain/src/settings/evChargingCurrentLimits';
import { EV_SMART_TASK_SETTINGS } from '../../packages/shared-domain/src/settings/evSmartTaskSettings';
import { readLastResortDevices } from '../../packages/shared-domain/src/settings/lastResortDevices';
import { isShedBehaviorsSetting } from '../../packages/shared-domain/src/settings/shedBehaviors';
import { readTemperatureControlModes } from '../../packages/shared-domain/src/settings/temperatureControl';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import { isBooleanMap, isDeviceControlProfiles, isPlainObjectRecord, isStringMap } from '../utils/appTypeGuards';
import {
  createSettingsHolder, perDeviceMap, withoutEntries, type SettingsHolderPort, type SettingsHolderShape,
} from '../utils/settingsHolder';
import {
  BUDGET_EXEMPT_DEVICES, CONTROLLABLE_DEVICES, DEVICE_BINARY_SWITCHES, DEVICE_CONTROL_PROFILES,
  DEVICE_DRIVER_OVERRIDES, DEVICE_PHASE_CONNECTIONS, DEVICE_POWER_CONTROL_MODES, DEVICE_POWER_SOURCES,
  DEVICE_START_POLICIES, DEVICE_TARGET_POWER_CONFIGS, DEVICE_TARGET_POWER_REACHABILITY, DEVICE_TEMPERATURE_SOURCES,
  EV_BOOST_SETTINGS, EV_CAR_ASSOCIATIONS, EV_CAR_CURRENT_LIMITS, EV_CHARGE_TARGET_SETTINGS, EV_CHARGER_CURRENT_LIMITS,
  EV_CHARGING_SESSION_SMOOTHING, LAST_RESORT_DEVICES, MANAGED_DEVICES, NATIVE_EV_WIRING_DEVICES, OVERSHOOT_BEHAVIORS,
  TEMPERATURE_BOOST_SETTINGS, TEMPERATURE_CONTROL_DISABLED_DEVICES, TEMPERATURE_CONTROL_MODES,
} from '../utils/settingsKeys';
import { CHARGING_CURRENT_CONTROL } from './chargingCurrentControl';
import { readChargingCurrentSetup } from './chargingCurrentProjection';
import { parseRecordSetting, type DeviceControlSettings } from './deviceControlSettings';
import { normalizeCompleteTargetPowerReachabilityByDevice } from '../utils/targetPowerConfig';

const carIdsOf = (entry: unknown): readonly unknown[] => (
  isPlainObjectRecord(entry) && Array.isArray(entry.carIds) ? entry.carIds : []
);

/** A charger's entry without the cars, the rest of it unchanged; undefined once no car is left. */
const withoutCars = (entry: unknown, ids: ReadonlySet<string>): unknown => {
  const carIds = carIdsOf(entry);
  const kept = carIds.filter((carId) => typeof carId !== 'string' || !ids.has(carId));
  if (!isPlainObjectRecord(entry) || kept.length === carIds.length) return entry;
  if (kept.length === 0) return undefined;
  const { assumedCarId, ...rest } = entry;
  const keepsAssumed = assumedCarId !== undefined && !(typeof assumedCarId === 'string' && ids.has(assumedCarId));
  return { ...rest, carIds: kept, ...(keepsAssumed ? { assumedCarId } : {}) };
};

/** `ev_car_associations` names devices on both sides: the charger as key, its cars in the entry. */
const carAssociations: SettingsHolderShape = {
  accepts: isPlainObjectRecord,
  deviceIds: (stored) => Object.entries(stored).flatMap(([chargerId, entry]) => [
    chargerId, ...carIdsOf(entry).filter((carId): carId is string => typeof carId === 'string'),
  ]),
  without: (stored, ids) => {
    const chargers = withoutEntries(stored, (chargerId) => ids.has(chargerId));
    const next = Object.entries(chargers).map(([chargerId, entry]) => [chargerId, withoutCars(entry, ids)] as const);
    return next.every(([chargerId, entry]) => chargers[chargerId] === entry)
      ? chargers : Object.fromEntries(next.filter(([, entry]) => entry !== undefined));
  },
};

/** Every per-device settings map, in the order they are cleared: Managed first. */
const DEVICE_CONTROL_MAPS: readonly (readonly [key: string, shape: SettingsHolderShape])[] = [
  [MANAGED_DEVICES, perDeviceMap(isBooleanMap)],
  [CONTROLLABLE_DEVICES, perDeviceMap(isBooleanMap)],
  [BUDGET_EXEMPT_DEVICES, perDeviceMap(isBooleanMap)],
  [DEVICE_POWER_SOURCES, perDeviceMap((raw) => readDevicePowerSources(raw) !== undefined)],
  [LAST_RESORT_DEVICES, perDeviceMap((raw) => readLastResortDevices(raw) !== undefined)],
  [DEVICE_BINARY_SWITCHES, perDeviceMap((raw) => readDeviceBinarySwitches(raw) !== undefined)],
  [DEVICE_TEMPERATURE_SOURCES, perDeviceMap((raw) => readDeviceTemperatureSources(raw) !== undefined)],
  [DEVICE_PHASE_CONNECTIONS, perDeviceMap(isDevicePhaseConnectionMap)],
  [DEVICE_START_POLICIES, perDeviceMap(isDeviceStartPolicyMap)],
  [TEMPERATURE_CONTROL_MODES, perDeviceMap((raw) => readTemperatureControlModes(raw) !== null)],
  [TEMPERATURE_CONTROL_DISABLED_DEVICES, perDeviceMap(isBooleanMap)],
  [TEMPERATURE_BOOST_SETTINGS, perDeviceMap(isPlainObjectRecord)],
  [EV_BOOST_SETTINGS, perDeviceMap(isPlainObjectRecord)],
  [EV_CHARGE_TARGET_SETTINGS, perDeviceMap(isPlainObjectRecord)],
  [EV_CHARGING_SESSION_SMOOTHING, perDeviceMap(isPlainObjectRecord)],
  [EV_SMART_TASK_SETTINGS, perDeviceMap(isPlainObjectRecord)],
  [EV_CAR_ASSOCIATIONS, carAssociations],
  [EV_CAR_CURRENT_LIMITS, perDeviceMap(isEvChargingCurrentLimitsMap)],
  [EV_CHARGER_CURRENT_LIMITS, perDeviceMap(isEvChargingCurrentLimitsMap)],
  [NATIVE_EV_WIRING_DEVICES, perDeviceMap(isBooleanMap)],
  [DEVICE_DRIVER_OVERRIDES, perDeviceMap(isStringMap)],
  [DEVICE_CONTROL_PROFILES, perDeviceMap(isDeviceControlProfiles)],
  [DEVICE_POWER_CONTROL_MODES, perDeviceMap(isDevicePowerControlModes)],
  [OVERSHOOT_BEHAVIORS, perDeviceMap(isShedBehaviorsSetting)],
  [DEVICE_TARGET_POWER_CONFIGS, perDeviceMap((raw) => parseRecordSetting(raw) !== undefined)],
  // After the configurations: evidence still held is written again only for a configured charger.
  [DEVICE_TARGET_POWER_REACHABILITY, perDeviceMap(
    (raw) => normalizeCompleteTargetPowerReachabilityByDevice(raw) !== undefined,
  )],
  [CHARGING_PHASE_SETTINGS_KEY, perDeviceMap(isChargingPhaseSettingsMap)],
];

/** Read afresh from settings on every use, so no copy has to adopt the write. */
const chargingCurrentSetups = perDeviceMap((raw) => (
  isPlainObjectRecord(raw) && Object.values(raw).every((setup) => readChargingCurrentSetup(setup) !== undefined)
));

/** The holders of every map above; each write is adopted by the running settings at once. */
export const createDeviceControlDataHolders = (
  settings: SettingsHolderPort, deviceControl: Pick<DeviceControlSettings, 'reload'>,
): DeviceDataHolder[] => [
  ...DEVICE_CONTROL_MAPS.map(([key, shape]) => (
    createSettingsHolder(settings, key, shape, () => deviceControl.reload())
  )),
  createSettingsHolder(settings, CHARGING_CURRENT_CONTROL, chargingCurrentSetups),
];
