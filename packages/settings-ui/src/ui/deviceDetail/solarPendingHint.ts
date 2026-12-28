import { MAIN_HOME_ID } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import {
  deviceDetailDumpLoadRow, deviceDetailSolarPendingHint, deviceDetailSurplusOptRow,
  deviceDetailSurplusTrackRow, settingsPowerSourceSelect,
} from '../dom.ts';
import type { SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import { getHomeIdForUiDevice } from '../homeScopeMembership.ts';
import { isPriceOnlyDevice } from '../operatingMode.ts';
import { resolveMissingSolarSurplusNote, resolveSurplusControlAvailable, state } from '../state.ts';
import { resolveDeviceDetailControlState } from './controlState.ts';
import { isDumpLoadDeviceShape, setDeviceDetailDumpLoadControl } from './solarSurplus.ts';
import { isSurplusTrackingDeviceShape, setDeviceDetailSurplusTrackingControl } from './solarSurplusTracking.ts';

/** The binary and level solar rows, then what stands in their place while solar is on its way. */
export const syncDeviceDetailSolarRows = (
  deviceId: string | null,
  device: SettingsUiDeviceDetailItem | null,
): void => {
  setDeviceDetailDumpLoadControl(deviceId, device);
  setDeviceDetailSurplusTrackingControl(deviceId, device);
  setDeviceDetailSolarPendingHint(deviceId, device);
};

/**
 * The solar rows stay hidden until the home's surplus pool can open, because a
 * switch there could not do anything yet. Show the missing prerequisite for a
 * device that could use solar, including before the home has recorded export.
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
  const rowShown = [deviceDetailSurplusOptRow, deviceDetailDumpLoadRow, deviceDetailSurplusTrackRow]
    .some((row) => row !== null && !row.hidden);
  const pending = candidate && getHomeIdForUiDevice(device.id) === MAIN_HOME_ID
    && !rowShown && state.devicesLoaded && !resolveSurplusControlAvailable();
  deviceDetailSolarPendingHint.textContent = pending
    ? resolveMissingSolarSurplusNote(isPriceOnlyDevice(device.id), settingsPowerSourceSelect?.value === 'flow')
    : '';
  deviceDetailSolarPendingHint.hidden = !pending;
};
