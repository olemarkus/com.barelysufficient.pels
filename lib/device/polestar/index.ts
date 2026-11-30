import type { DeviceAdapter } from '../deviceAdapter';
import { bindCarChargeLimit, readCarChargeLimitPercent } from '../carChargeLimit';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const chargeLimit = bindCarChargeLimit('target_polestarChargeLimit', readCarChargeLimitPercent);

export const polestarCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:com.Coderax.Polestar:vehicle',
  projectRead: (device) => [chargeLimit.project(device)],
  routeReport: chargeLimit.route,
};
