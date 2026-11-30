import type { DeviceAdapter } from '../deviceAdapter';
import { bindCarChargeLimit } from '../carChargeLimit';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const carDrivers = new Set(['homey:app:com.hyundai:car', 'homey:app:com.kia:car']);
const acTargets = new Set(['50', '60', '70', '80', '90', '100']);
const chargeLimit = bindCarChargeLimit('charge_target_slow', (value) => (
  typeof value === 'string' && acTargets.has(value) ? Number(value) : undefined
));

export const hyundaiKiaCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => carDrivers.has(device.driverId),
  projectRead: (device) => [chargeLimit.project(device)],
  routeReport: chargeLimit.route,
};
