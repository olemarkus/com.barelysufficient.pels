import type { DeviceAdapter } from '../deviceAdapter';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// The Philips Air app registers its fan heaters (driver `deviceHeaterCoap`) as
// class `fan`, the class it uses for its air purifiers. The heater is an
// ordinary electric room heater: `onoff` switches it, `target_temperature` is
// its thermostat and `measure_power` reports its draw for the selected heater
// mode. Read this driver as a heater so it is listed and limited like one.
// The app's purifier drivers stay out: they are fans.
const PHILIPS_AIR_HEATER_DRIVER_ID = 'homey:app:com.athom.philipsair:deviceHeaterCoap';

export const philipsAirHeaterAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === PHILIPS_AIR_HEATER_DRIVER_ID,
  identity: (device) => ({ ...device, class: 'heater' }),
};
