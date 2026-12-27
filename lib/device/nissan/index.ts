import type { DeviceAdapter } from '../deviceAdapter';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { presentCarWithPlugState } from '../carPlugStateProjection';
import { carHomeFlagBinding } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// A Nissan read through the MyNissan app (`eu.nissanconnect`, driver `ev`), which
// publishes the car as a sensor: `car_plugged` says the cable is plugged in,
// `car_charging` that the car is charging, and `car_at_home` that it is home.
const car = presentCarWithPlugState('car_plugged', 'car_charging', bindCarCapabilities([
  carHomeFlagBinding('car_at_home'),
]));

export const nissanCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:eu.nissanconnect:ev',
  identity: car.identity,
  projectRead: (device) => [car.project(device)],
  routeReport: car.route,
};
