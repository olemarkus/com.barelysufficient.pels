import type { DeviceAdapter } from '../deviceAdapter';
import { bindCarChargeLimit, readCarChargeLimitPercent } from '../carChargeLimit';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const chargeLimit = bindCarChargeLimit('target_soc', readCarChargeLimitPercent);

export const skodaCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:be.functor.skoda:car',
  projectRead: (device) => [chargeLimit.project(device)],
  routeReport: chargeLimit.route,
};
