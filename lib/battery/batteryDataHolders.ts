/** The battery owner's per-device settings, as device-data holders (`lib/ports/deviceDataHolder.ts`). */
import { parseBatteryControlDevices } from '../../packages/shared-domain/src/settings/batteryControlDevices';
import {
  CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, parseContinuousBatteryPlanConfigs,
} from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import { createSettingsHolder, perDeviceMap, type SettingsHolderPort } from '../utils/settingsHolder';
import { BATTERY_CONTROL_DEVICES } from '../utils/settingsKeys';
import { areManagedChoicesSettled } from './batteryControlSettings';

/**
 * A cleared battery is not managed, like any device its owner has made no
 * choice for. Nothing is cleared until the choices are settled: a battery
 * cleared before that would be stored as managed when they are.
 */
const createManagedHolder = (settings: SettingsHolderPort): DeviceDataHolder => {
  const holder = createSettingsHolder(settings, BATTERY_CONTROL_DEVICES, perDeviceMap(
    (raw) => parseBatteryControlDevices(raw) !== null,
  ));
  return { ...holder, clear: (ids) => areManagedChoicesSettled(settings) && holder.clear(ids) };
};

export const createBatteryDataHolders = (settings: SettingsHolderPort): DeviceDataHolder[] => [
  createManagedHolder(settings),
  createSettingsHolder(settings, CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, perDeviceMap(
    (raw) => parseContinuousBatteryPlanConfigs(raw) !== null,
  )),
];
