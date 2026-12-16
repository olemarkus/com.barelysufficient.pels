import type { DeviceAdapter } from '../deviceAdapter';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const APP_URI = 'homey:app:com.martech.stellantisvehicles';

// A Citroën, DS, Opel or Peugeot read through the Stellantis Vehicles app, one
// driver per brand. It reports the standard car capabilities; only waking it
// is the app's own, with one Flow action card per driver.
const WAKE_CARD_BY_DRIVER: ReadonlyMap<string, string> = new Map([
  [`${APP_URI}:MyCitroen`, 'wakeup_mycitroen'],
  [`${APP_URI}:MyDS`, 'wakeup_myds'],
  [`${APP_URI}:MyOpel`, 'wakeup_myopel'],
  [`${APP_URI}:MyPeugeot`, 'wakeup_mypeugeot'],
]);

export const stellantisCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => WAKE_CARD_BY_DRIVER.has(device.driverId),
  carWakeAction: (device) => {
    const actionId = WAKE_CARD_BY_DRIVER.get(device.driverId);
    return actionId === undefined
      ? { kind: 'none' } : { kind: 'app_action', appUri: APP_URI, step: { deviceId: device.id, actionId, args: {} } };
  },
};
