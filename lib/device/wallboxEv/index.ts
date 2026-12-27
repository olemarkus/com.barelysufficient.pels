/**
 * The Wallbox EV app (`nl.luukschakenraad.wallbox`, `wallbox` driver) at the
 * SDK seam. See `notes/native-wiring/wallbox-ev.md`.
 *
 * The app carries out `target_power` in mode `homey` and refuses a start there
 * without a target high enough to charge. It never sets a target itself, so a
 * new charger reports none: PELS writes its step before starting the charger.
 *
 * `eco_smart` and `car_connected` tell its chargers apart from the community
 * Wallbox app's, which declare the same `status`, `locked` and
 * `evcharger_charging`.
 */
import type { DeviceAdapter } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const DRIVER_IDS = new Set(['homey:app:nl.luukschakenraad.wallbox:wallbox', 'nl.luukschakenraad.wallbox:wallbox']);
const IDENTIFYING_CAPABILITIES = ['eco_smart', 'car_connected', 'target_power_mode'];

function isWallboxEv(device: HomeyDeviceLike): boolean {
  return DRIVER_IDS.has(device.driverId.trim().toLowerCase());
}

export const wallboxEvAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isWallboxEv,
  matchesCapabilities: (capabilities) => IDENTIFYING_CAPABILITIES.every((id) => capabilities.includes(id)),
  stepActivationOrder: 'current_before_start',
};
