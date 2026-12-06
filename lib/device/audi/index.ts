import type { DeviceAdapter } from '../deviceAdapter';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { carHomeFlagBinding } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// An Audi read through the Audi app (`com.audi.etron`, drivers `audi-ev` and
// `audi-hybrid`). Its `is_home` flag says whether the car is at home.
const carDrivers: ReadonlySet<string> = new Set([
  'homey:app:com.audi.etron:audi-ev',
  'homey:app:com.audi.etron:audi-hybrid',
]);
const car = bindCarCapabilities([carHomeFlagBinding('is_home')]);

export const audiCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => carDrivers.has(device.driverId),
  projectRead: (device) => [car.project(device)],
  routeReport: car.route,
};
