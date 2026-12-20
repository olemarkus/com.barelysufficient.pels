import type { HomeyDeviceLike } from '../../utils/types';
import type { DeviceAdapter } from '../deviceAdapter';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const HEATING_CAPABILITIES = new Set([
  'target_temperature',
  'measure_temperature',
  'measure_power',
  'meter_power',
]);

function projectHeating(device: HomeyDeviceLike): HomeyDeviceLike {
  // The main switch powers the whole heat pump, including hot water.
  const capabilities = device.capabilities.filter((id) => HEATING_CAPABILITIES.has(id));
  return {
    ...device,
    capabilities,
    capabilitiesObj: Object.fromEntries(capabilities.map((id) => [id, device.capabilitiesObj[id]])),
    selectedBinarySwitch: undefined,
  };
}

export const thermiaHeatPumpAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.class === 'heatpump' && device.driverId === 'homey:app:com.thermia:heatpump',
  projectRead: (device) => [projectHeating(device)],
};
