import type { DeviceAdapter } from '../deviceAdapter';
import { carChargeLimitBinding, readCarChargeLimitPercent } from '../carChargeLimit';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { carHomeFlagBinding } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const car = bindCarCapabilities([
  carChargeLimitBinding('target_polestarChargeLimit', readCarChargeLimitPercent),
  carHomeFlagBinding('measure_polestarAtHome'),
]);

export const polestarCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:com.Coderax.Polestar:vehicle',
  projectRead: (device) => [car.project(device)],
  routeReport: car.route,
};
