import type { DeviceAdapter } from '../deviceAdapter';
import { carChargeLimitBinding } from '../carChargeLimit';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { carCoordinateBindings } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const carDrivers = new Set(['homey:app:com.hyundai:car', 'homey:app:com.kia:car']);
const acTargets = new Set(['50', '60', '70', '80', '90', '100']);
const car = bindCarCapabilities([
  carChargeLimitBinding('charge_target_slow', (value) => (
    typeof value === 'string' && acTargets.has(value) ? Number(value) : undefined
  )),
  ...carCoordinateBindings('latitude', 'longitude'),
]);

export const hyundaiKiaCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => carDrivers.has(device.driverId),
  projectRead: (device) => [car.project(device)],
  routeReport: car.route,
};
