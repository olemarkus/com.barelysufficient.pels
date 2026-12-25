import type { HomeyDeviceLike } from '../../utils/types';
import type { DeviceCapabilityMap } from '../managerControl';
import type { SteppedLoadProfile } from '../../../packages/contracts/src/types';
import { resolveCurrentStep } from '../currentSwitchCharger';
const normalizeText = (value: unknown): string => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const EASEE_CHARGER_CURRENT_CAPABILITY_ID = 'target_charger_current';

// The app's Flow action card for the same write. A user Flow using it is a
// conflict exactly as a Flow writing the capability would be, so it belongs in
// the owned native-write set the flow-conflict classifier intersects.
export const EASEE_CHARGER_CURRENT_FLOW_CARD_ID = 'setDynamicChargerCurrent';
/**
 * The smallest current an Easee charges at. Below it (0-5 A) the charger
 * pauses and draws nothing, so PELS reads any such current as the off step.
 */
export const EASEE_MIN_CHARGING_CURRENT_A = 6;
const EASEE_OWNER_URIS = new Set(['homey:app:no.easee']);
const EASEE_CHARGER_DRIVER_IDS = new Set([
  'homey:app:no.easee:charger',
  'no.easee:charger',
]);

export function isEaseeChargerCurrentCandidate(
  device: HomeyDeviceLike,
  capabilityObj: DeviceCapabilityMap,
): boolean {
  return isEaseeChargerDevice(device)
    && capabilityObj[EASEE_CHARGER_CURRENT_CAPABILITY_ID]?.setable === true;
}

export function isEaseeChargerDevice(device: HomeyDeviceLike): boolean {
  if (EASEE_OWNER_URIS.has(normalizeText(device.ownerUri))) return true;
  return EASEE_CHARGER_DRIVER_IDS.has(normalizeText(device.driverId));
}


export function resolveReportedCurrentStep(
  profile: SteppedLoadProfile,
  capabilityObj: DeviceCapabilityMap,
): string | undefined {
  // The current is the whole answer. Easee's `onoff` mirrors "is charging"
  // (and a paused charger keeps its current), so an off-by-onoff fallback
  // would misreport a paused 16 A charger as standing on the off step.
  const currentA = capabilityObj[EASEE_CHARGER_CURRENT_CAPABILITY_ID]?.value;
  return typeof currentA === 'number' && Number.isFinite(currentA) ? resolveCurrentStep(profile, currentA) : undefined;
}
