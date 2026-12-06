import type { DeviceAdapter } from '../deviceAdapter';
import { carChargeLimitBinding, readCarChargeLimitPercent } from '../carChargeLimit';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { carCoordinateBindings } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const car = bindCarCapabilities([
  carChargeLimitBinding('target_soc', readCarChargeLimitPercent),
  ...carCoordinateBindings('vehicle_latitude', 'vehicle_longitude'),
]);

export const skodaCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:be.functor.skoda:car',
  projectRead: (device) => [car.project(device)],
  routeReport: car.route,
};
