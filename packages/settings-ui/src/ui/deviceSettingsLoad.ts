import { loadDeviceControlProfiles } from './deviceControlProfiles.ts';
import { loadEvCarCurrentLimits, loadEvChargerCurrentLimits } from './deviceDetail/chargingCurrentLimits.tsx';
import { loadEvSmartTaskSettings } from './deviceDetail/evSmartTaskSettings.ts';
import {
  loadDeviceExpectedPowerOverrides,
  loadEvBoostSettings,
  loadEvCarAssociations,
  loadEvChargeTargetSettings,
  loadEvChargingSessionSmoothingSettings,
  loadShedBehaviors,
  loadTemperatureBoostSettings,
} from './deviceDetail/index.ts';
import { loadDeferredObjectiveSettings } from './deferredObjectiveSettings.ts';
import { invalidateAllSettingCaches } from './homey.ts';
import { loadModeAndPriorities } from './modes.ts';
import { reloadPriceOptimizationSettings } from './priceConfigSettingsIo.ts';
import { refreshDevicesForUi } from './uiRefreshTasks.ts';

/** Every per-device settings map the page keeps a copy of, apart from modes, priorities and price settings. */
export const loadDeviceSettings = (): Promise<unknown> => Promise.all([
  loadDeviceControlProfiles(),
  loadShedBehaviors(),
  loadTemperatureBoostSettings(),
  loadEvBoostSettings(),
  loadEvChargingSessionSmoothingSettings(),
  loadEvSmartTaskSettings(),
  loadEvChargeTargetSettings(),
  loadDeviceExpectedPowerOverrides(),
  loadEvCarAssociations(),
  loadEvCarCurrentLimits(),
  loadEvChargerCurrentLimits(),
]);

/**
 * The runtime cleared a device's data. The page's copies are read again before
 * anything can be edited from them: a save of a whole map would put the cleared
 * device back.
 */
export const reloadAfterDeviceDataClear = async (): Promise<void> => {
  invalidateAllSettingCaches();
  await Promise.all([
    loadModeAndPriorities(),
    loadDeviceSettings(),
    reloadPriceOptimizationSettings(),
    loadDeferredObjectiveSettings(),
  ]);
  refreshDevicesForUi();
};
