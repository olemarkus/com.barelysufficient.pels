import {
  FINISH_CHARGING_SETUP, VEHICLE_CHARGING_SETUP_HINT, vehicleChargingConsentMissing,
} from './chargingSetupFacts.ts';
import { hasOpenSmartTask, resolveHomeHasSolar, state } from './state.ts';
import { supportsTemperatureControlDevice, type SettingsUiDeviceListItem } from './deviceUtils.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { isSetupDeviceLimitable, readSetupLimitsInForce } from './setupPathFacts.ts';
import { REVIEW_DEVICE_NO_JOB, type SetupReviewDevice } from './views/SetupJourney.tsx';
import { chargingPriorityGroup, orderModePriorityDevices, rankDisplayedModePriorities } from './modePriorityDisplay.ts';
import { resolveSolarSetupAction } from './setupDevices.ts';
import { previewStatuses, readReviewTarget, type SetupPreview } from './setupPreview.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { followsPrices, readMainHomeManagedDevices } from './mainHomeDevices.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';
import { describeSetupBatteryJob } from './setupBatteryPlan.ts';
import { isMainPriceOnly } from './operatingMode.ts';

// The managed devices the setup review lists, with what PELS will do with each.

// Power-limit control has something to act on while a limit is in force, and
// a battery's also while there is solar to store. Until the limits have been
// read it is named as saved.
const limitControlActs = (device: SettingsUiDeviceListItem): boolean => !isMainPriceOnly() && (
  readSetupLimitsInForce() !== false || (isHomeBatteryClassKey(device.deviceClass) && resolveHomeHasSolar())
);

const solarChargingSetupMissing = (deviceId: string): boolean => (
  state.priceOptimizationSettings[deviceId]?.surplusWilling === true && vehicleChargingConsentMissing(deviceId)
);

// What PELS will do with the device once it manages it: each saved control
// that has something to act on. Price-based control acts while PELS responds to
// prices, as Power-limit control does while a limit is in force.
const describeDeviceJobs = (device: SettingsUiDeviceListItem): string | null => {
  if (state.loadedModeHomeId !== MAIN_HOME_ID) return null;
  if (!isMainPriceOnly() && solarChargingSetupMissing(device.id)) return REVIEW_DEVICE_NO_JOB;
  const solar = isMainPriceOnly() ? null : resolveSolarSetupAction(device);
  const jobs = [
    supportsTemperatureControlDevice(device) ? 'Follows mode temperatures' : null,
    isSetupDeviceLimitable(device.id) && limitControlActs(device) ? 'Power-limit control on' : null,
    describeSetupBatteryJob(device, isSetupDeviceLimitable(device.id)),
    followsPrices(device) ? 'Price-based control on' : null,
    hasOpenSmartTask(device.id) ? 'Smart task set' : null,
    solar?.configured ? solar.label : null,
  ].filter((job): job is string => job !== null);
  return jobs.length > 0 ? jobs.join(' · ') : REVIEW_DEVICE_NO_JOB;
};

export const readReviewDevices = (preview: SetupPreview): SetupReviewDevice[] => {
  const managed = readMainHomeManagedDevices();
  if (managed.state !== 'ready') return [];
  const mode = state.loadedModeHomeId === MAIN_HOME_ID ? state.activeMode : null;
  const statuses = previewStatuses(preview);
  const ordered = mode === null ? managed.devices
    : orderModePriorityDevices(state.modePriorityCatalog, mode, managed.devices);
  return rankDisplayedModePriorities(ordered, chargingPriorityGroup)
    .map(({ item: device, rank }) => ({
      id: device.id,
      name: formatDisplayDeviceName(device.name),
      control: describeDeviceJobs(device),
      status: statuses.get(device.id) ?? null,
      ...(!isMainPriceOnly() && solarChargingSetupMissing(device.id) ? {
        setupAction: { label: FINISH_CHARGING_SETUP, focus: 'charging-control' as const,
          hint: VEHICLE_CHARGING_SETUP_HINT },
      } : {}),
      configuration: [
        ...(mode === null || isMainPriceOnly() ? [] : [`Priority ${rank}`]),
        ...readReviewTarget(device, mode),
      ],
    }));
};
