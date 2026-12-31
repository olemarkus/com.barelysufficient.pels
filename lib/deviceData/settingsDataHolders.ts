/**
 * Every settings-held store of per-device data, in the order a device is
 * cleared: Managed before the mode catalogs, which rank a managed device again.
 * Each holder is its key owner's; this is the one list of them
 * (`lib/ports/deviceDataHolder.ts`).
 */
import { APPLIANCE_SETTINGS } from '../../packages/shared-domain/src/settings/applianceSettings';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { createDismissalDataHolder } from '../app/recommendationAcknowledgement';
import { createBatteryDataHolders } from '../battery/batteryDataHolders';
import { createDeviceControlDataHolders } from '../device/deviceControlDataHolders';
import type { DeviceControlSettings } from '../device/deviceControlSettings';
import { createHomeDataHolders } from '../home/homeDataHolders';
import { createExternalOffDataHolder } from '../observer/externalOffHoldSettings';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { SettingsPort } from '../ports/homeyRuntime';
import { createPriceOptimizationDataHolder } from '../price/priceOptimizationSettingsStore';
import { createInverterCurtailmentDataHolder } from '../solar/inverterCurtailmentSettings';
import { createSettingsHolder, perDeviceMap } from '../utils/settingsHolder';

export const createSettingsDataHolders = (
  settings: SettingsPort, deviceControl: Pick<DeviceControlSettings, 'reload'>, adoptModeCatalogs: () => void,
): readonly DeviceDataHolder[] => [
  ...createDeviceControlDataHolders(settings, deviceControl),
  createExternalOffDataHolder(settings),
  ...createBatteryDataHolders(settings),
  createInverterCurtailmentDataHolder(settings),
  // Nothing in lib may import the appliance owner, which reads this key afresh on every use.
  createSettingsHolder(settings, APPLIANCE_SETTINGS, perDeviceMap(isUnknownRecord)),
  createPriceOptimizationDataHolder(settings),
  ...createHomeDataHolders(settings, adoptModeCatalogs),
  createDismissalDataHolder(settings),
];
