import type { HomeyDeviceLike } from '../../utils/types';
import type { CapabilityWrite, DeviceAdapter } from '../deviceAdapter';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

const MAIN_SWITCH = 'onoff';

const HEATING_CAPABILITIES = new Set([
  'target_temperature',
  'measure_temperature',
  'measure_power',
  'meter_power',
]);

const KEEP_SWITCHED_ON: readonly CapabilityWrite[] = [{ capabilityId: MAIN_SWITCH, value: true }];

function projectHeating(device: HomeyDeviceLike): HomeyDeviceLike {
  // The main switch powers the whole heat pump, including hot water. It is no
  // control of the heating view; PELS keeps it on (`keptCapabilityValues`).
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
  keptCapabilityValues: (device) => (
    device.capabilities.includes(MAIN_SWITCH) && device.capabilitiesObj[MAIN_SWITCH]?.setable !== false
      ? KEEP_SWITCHED_ON : []
  ),
};
