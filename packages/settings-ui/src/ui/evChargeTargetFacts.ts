import type { EvChargeTargetSettings } from '../../../contracts/src/types.ts';
import { resolveChargerStopPercent } from '../../../shared-domain/src/everydayTarget.ts';
import { resolveDeviceStartPolicy } from '../../../shared-domain/src/settings/deviceStartPolicy.ts';
import { resolveActiveEvChargeTarget } from '../../../shared-domain/src/settings/evChargeTarget.ts';
import { supportsPowerDevice, type SettingsUiDeviceListItem } from './deviceUtils.ts';
import { state } from './state.ts';

export const CHARGE_TARGETS_UPDATED = 'charge-targets-updated';

export const publishChargeTargets = (settings: EvChargeTargetSettings): void => {
  state.evChargeTargetSettings = settings;
  state.evChargeTargetSettingsLoaded = true;
  document.dispatchEvent(new Event(CHARGE_TARGETS_UPDATED));
};

export type ChargeTargetLever = 'power_limit' | 'smart_task_start' | 'none';

export const resolveChargeTargetLever = (deviceId: string): ChargeTargetLever => {
  if (state.controllableMap[deviceId] === true) return 'power_limit';
  return resolveDeviceStartPolicy(state.deviceStartPolicyMap, deviceId) === 'pels_only' ? 'smart_task_start' : 'none';
};

// A full charge leaves the stop to the car. The owner can still ask PELS
// to hold charging until the car reports its level.
export const describeChargeTargetJob = (device: SettingsUiDeviceListItem): string | null => {
  if (!device.isEvCharger || !supportsPowerDevice(device)
    || resolveChargeTargetLever(device.id) === 'none') return null;
  const target = resolveActiveEvChargeTarget(state.evChargeTargetSettings[device.id]);
  const percent = resolveChargerStopPercent(target);
  if (percent !== undefined) return `Battery level target ${percent}%`;
  return target?.chargeBeforeLevelKnown === false ? 'Hold charging until the battery level is known' : null;
};
