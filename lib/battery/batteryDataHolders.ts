/** The battery owner's per-device settings, as device-data holders (`lib/ports/deviceDataHolder.ts`). */
import { parseBatteryControlDevices } from '../../packages/shared-domain/src/settings/batteryControlDevices';
import {
  CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, parseContinuousBatteryPlanConfigs,
} from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import { createSettingsHolder, perDeviceMap, type SettingsHolderPort } from '../utils/settingsHolder';
import { BATTERY_CONTROL_DEVICES } from '../utils/settingsKeys';

/** A cleared battery is Managed again, as every battery PELS has no choice for is. */
export const createBatteryDataHolders = (settings: SettingsHolderPort): DeviceDataHolder[] => [
  createSettingsHolder(settings, BATTERY_CONTROL_DEVICES, perDeviceMap(
    (raw) => parseBatteryControlDevices(raw) !== null,
  )),
  createSettingsHolder(settings, CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, perDeviceMap(
    (raw) => parseContinuousBatteryPlanConfigs(raw) !== null,
  )),
];
