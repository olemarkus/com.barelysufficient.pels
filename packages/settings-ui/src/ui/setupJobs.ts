import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import type { DeviceDetailFocus } from './cardActivation.ts';
import {
  FINISH_CHARGING_SETUP, VEHICLE_CHARGING_SETUP_HINT, vehicleChargingConsentMissing,
} from './chargingSetupFacts.ts';
import { supportsPowerLimiting } from './deviceDetail/temperaturePolicy.ts';
import { isLastResortConfigured } from './devicePowerSetup.ts';
import { resolveUnreadPowerNeed, powerReadingWays } from './devicePowerNeed.ts';
import { supportsTemperatureControlDevice, type SettingsUiDeviceListItem } from './deviceUtils.ts';
import { describeChargeTargetJob } from './evChargeTargetFacts.ts';
import { followsPrices } from './mainHomeDevices.ts';
import { isMainPriceOnly } from './operatingMode.ts';
import { describeSetupBatteryJob, resolveSetupBatteryGoal } from './setupBatteryPlan.ts';
import { resolveSolarSetupAction, type SolarSetupAction } from './setupDevices.ts';
import { isSetupDeviceLimitable, readSetupLimitsInForce, readSetupRespondsToPrices } from './setupPathFacts.ts';
import {
  hasOpenSmartTask, resolveHomeHasSolar, resolveSolarSurplusPending, resolveSurplusControlAvailable, state,
} from './state.ts';

// A job describes the owner's configured purpose. The live plan says whether
// it acts now (a charger waiting for a car still has a job).
export type SetupJob =
  | { kind: 'unchecked' | 'none' }
  | { kind: 'configured'; description: string }
  | { kind: 'blocked'; label: string; focus: DeviceDetailFocus; hint: string };

export type SetupDevice = { id: string; name: string; job: SetupJob };

const powerControlApplies = (device: SettingsUiDeviceListItem): boolean => (
  !isMainPriceOnly() && isSetupDeviceLimitable(device.id)
    && (readSetupLimitsInForce() === true || (isHomeBatteryClassKey(device.deviceClass) && resolveHomeHasSolar()))
);

const solarJob = (solar: SolarSetupAction | null): string | null => {
  if (!solar?.configured || solar.hint) return null;
  if (resolveSurplusControlAvailable()) return solar.label;
  return resolveSolarSurplusPending() ? 'Waiting for the first solar surplus' : null;
};

const configuredJobs = (device: SettingsUiDeviceListItem, solar: SolarSetupAction | null): string[] => {
  const { id } = device;
  const canLimit = isHomeBatteryClassKey(device.deviceClass) || supportsPowerLimiting(device)
    || isLastResortConfigured(id);
  return [
    !isMainPriceOnly() && supportsTemperatureControlDevice(device) ? 'Follows mode temperatures' : null,
    powerControlApplies(device) && canLimit ? 'Power-limit control on' : null,
    describeSetupBatteryJob(device, isSetupDeviceLimitable(id)),
    isMainPriceOnly() ? null : describeChargeTargetJob(device),
    followsPrices(device) ? 'Price-based control on' : null,
    hasOpenSmartTask(id) ? 'Smart task set' : null,
    solarJob(solar),
  ].filter((job): job is string => job !== null);
};

const remainingSetup = (device: SettingsUiDeviceListItem): SetupJob => {
  const plan = resolveSetupBatteryGoal(device);
  if (plan?.state === 'blocked') {
    return { kind: 'blocked', label: 'Review battery setup', focus: plan.focus, hint: plan.reason };
  }
  if (readSetupLimitsInForce() === null || readSetupRespondsToPrices() === null
    || (device.isEvCharger && !isMainPriceOnly() && !state.evChargeTargetSettingsLoaded)
    || !state.priceOptimizationSettingsLoaded || state.deferredObjectiveSettingsReadState !== 'ready'
    || plan?.state === 'loading' || plan?.state === 'unavailable') {
    return { kind: 'unchecked' };
  }
  return { kind: 'none' };
};

const assessJob = (device: SettingsUiDeviceListItem): SetupJob => {
  if (state.loadedModeHomeId !== MAIN_HOME_ID || !state.deviceSettingMapsLoaded) return { kind: 'unchecked' };
  const { id } = device;
  if (vehicleChargingConsentMissing(id)) {
    return {
      kind: 'blocked', label: FINISH_CHARGING_SETUP, focus: 'charging-control', hint: VEHICLE_CHARGING_SETUP_HINT,
    };
  }
  const solar = resolveSolarSetupAction(device);
  const jobs = configuredJobs(device, solar);
  if (jobs.length > 0) return { kind: 'configured', description: jobs.join(' · ') };
  if (solar?.configured && solar.hint) {
    return { kind: 'blocked', label: solar.actionLabel, focus: solar.focus, hint: solar.hint };
  }
  if (powerControlApplies(device) && resolveUnreadPowerNeed(device) !== 'none') {
    return { kind: 'blocked', label: 'Set up power reading', focus: 'power', hint: powerReadingWays(id) };
  }
  return remainingSetup(device);
};

export const assessSetupDevice = (device: SettingsUiDeviceListItem): SetupDevice => ({
  id: device.id, name: formatDisplayDeviceName(device.name), job: assessJob(device),
});
