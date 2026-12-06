import type { DeviceAdapter } from '../deviceAdapter';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { carCoordinateBindings } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// A Volvo read through the Volvo Cars app (`com.volvocars`, driver `cvehicle`),
// which reports the car's position as `location_latitude` and `location_longitude`.
const car = bindCarCapabilities(carCoordinateBindings('location_latitude', 'location_longitude'));

export const volvoCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:com.volvocars:cvehicle',
  projectRead: (device) => [car.project(device)],
  routeReport: car.route,
};
