import { deviceDetailSolarPendingHint, settingsPowerSourceSelect } from '../dom.ts';
import type { SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import { isPriceOnlyDevice } from '../operatingMode.ts';
import { resolveMissingSolarSurplusNote } from '../state.ts';
import { resolveDeviceDetailControlState } from './controlState.ts';
import { solarSetupMissingFor } from './solarAvailability.ts';
import { isDumpLoadDeviceShape, setDeviceDetailDumpLoadControl } from './solarSurplus.ts';
import { isSurplusTrackingDeviceShape, setDeviceDetailSurplusTrackingControl } from './solarSurplusTracking.ts';

/** The binary and level solar rows, then what the home still needs before the page's solar switch works. */
export const syncDeviceDetailSolarRows = (
  deviceId: string | null,
  device: SettingsUiDeviceDetailItem | null,
): void => {
  setDeviceDetailDumpLoadControl(deviceId, device);
  setDeviceDetailSurplusTrackingControl(deviceId, device);
  setDeviceDetailSolarPendingHint(deviceId, device);
};

/**
 * The solar switch is greyed out until the home's surplus pool can open, because
 * it could not do anything yet. Name the missing prerequisite under it, in every
 * home, so an owner knows the control exists and what it takes.
 */
const setDeviceDetailSolarPendingHint = (
  deviceId: string | null,
  device: SettingsUiDeviceDetailItem | null,
): void => {
  if (!deviceDetailSolarPendingHint) return;
  const controlState = resolveDeviceDetailControlState(device, deviceId ?? '');
  const candidate = deviceId !== null && device !== null && controlState.isManaged && (
    controlState.supportsTemperature
    || isDumpLoadDeviceShape(device, controlState)
    || isSurplusTrackingDeviceShape(device, controlState)
  );
  const pending = candidate && solarSetupMissingFor(device.id);
  deviceDetailSolarPendingHint.textContent = pending
    ? resolveMissingSolarSurplusNote(isPriceOnlyDevice(device.id), settingsPowerSourceSelect?.value === 'flow')
    : '';
  deviceDetailSolarPendingHint.hidden = !pending;
};
