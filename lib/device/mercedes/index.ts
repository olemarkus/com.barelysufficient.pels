import type { DeviceAdapter } from '../deviceAdapter';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { presentCarWithPlugState } from '../carPlugStateProjection';
import { carCoordinateBindings } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// A Mercedes-Benz read through its app (`com.mercedes.mbapi`, driver
// `mercedes-vehicle`). An electric car's `onoff_connector` says the cable is
// connected and `onoff_charging` that it is charging; the app can also publish
// the standard plug state itself, which PELS then reads as reported. A petrol or
// diesel car declares neither and stays as its app presents it.
const car = presentCarWithPlugState('onoff_connector', 'onoff_charging', bindCarCapabilities(
  carCoordinateBindings('measure_latitude', 'measure_longitude'),
));

export const mercedesCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:com.mercedes.mbapi:mercedes-vehicle',
  identity: car.identity,
  projectRead: (device) => [car.project(device)],
  routeReport: car.route,
};
