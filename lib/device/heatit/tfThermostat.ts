import type { CapabilityWrite, DeviceAdapter, SwitchWrite } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { HEATIT_CLEARED_READINGS } from './clearedReadings';

// Heatit TF thermostats on the Thermofloor app (`no.thermofloor`, drivers
// `TF_Thermostat` and `TF_Thermostat_FW1.92`). They declare no `onoff` and no
// power reading. The thermostat is switched by its setable `thermofloor_mode`
// (`Heat` is Comfort, `Energy Save Heat`, `Cool` and `Off`); its
// `thermofloor_onoff` is the relay's read-only heating state, not a switch.
// PELS reads the mode as `onoff`, on in every mode but `Off`, and writes `Off`
// or `Heat` back. PELS sets the temperature itself, so it turns the thermostat
// back on in Comfort.
const DRIVER_IDS: ReadonlySet<string> = new Set([
  'homey:app:no.thermofloor:tf_thermostat',
  'homey:app:no.thermofloor:tf_thermostat_fw1.92',
]);
const MODE = 'thermofloor_mode';
const HEATING_STATE = 'thermofloor_onoff';
const SWITCH = 'onoff';
const OFF_MODE = 'Off';
const ON_MODE = 'Heat';
const MODES: ReadonlySet<string> = new Set([ON_MODE, 'Energy Save Heat', 'Cool', OFF_MODE]);

const isTfThermostat = (device: HomeyDeviceLike): boolean => (
  DRIVER_IDS.has(device.driverId.trim().toLowerCase())
);

const switchFromMode = (value: unknown): unknown => (
  typeof value === 'string' && MODES.has(value) ? value !== OFF_MODE : value
);

/** The mode under the standard switch name, when the app declares it and no `onoff` of its own. */
function projectModeSwitch(device: HomeyDeviceLike): HomeyDeviceLike {
  if (!device.capabilities.includes(MODE) || device.capabilities.includes(SWITCH)) return device;
  const { [MODE]: mode, ...capabilitiesObj } = device.capabilitiesObj;
  // An empty entry is left out and a mode PELS does not know stays as
  // reported: the read contract then rejects the switch alone, as for `onoff`.
  const projected = mode === undefined || mode === null
    ? undefined : { ...mode, id: SWITCH, value: switchFromMode(mode.value) as boolean };
  return {
    ...device,
    capabilities: device.capabilities.map((id) => (id === MODE ? SWITCH : id)),
    capabilitiesObj: projected === undefined ? capabilitiesObj : { ...capabilitiesObj, [SWITCH]: projected },
  };
}

/** `view` is the accepted view: it carries `onoff` in place of the mode only where the projection made it. */
const isProjected = (view: { capabilities: readonly string[] }): boolean => (
  view.capabilities.includes(SWITCH) && !view.capabilities.includes(MODE)
);

const toModeWrite = (request: CapabilityWrite): CapabilityWrite => (
  request.capabilityId === SWITCH && typeof request.value === 'boolean'
    ? { capabilityId: MODE, value: request.value ? ON_MODE : OFF_MODE } : request
);

function tfSwitchWrite(
  snapshot: Parameters<DeviceAdapter['switchWrite']>[0], request: CapabilityWrite,
): SwitchWrite {
  const standard = standardDeviceAdapter.switchWrite(snapshot, request);
  return standard.kind === 'write' && isProjected(snapshot)
    ? { ...standard, write: toModeWrite(standard.write) } : standard;
}

export const heatitTfThermostatAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isTfThermostat,
  clearedReadings: HEATIT_CLEARED_READINGS,
  // A projected snapshot: the heating state with the mode's switch in place of the mode.
  matchesCapabilities: (capabilities) => capabilities.includes(HEATING_STATE) && isProjected({ capabilities }),
  projectRead: (device) => [projectModeSwitch(device)],
  routeReport: (device, capabilityId, value) => (
    capabilityId === MODE && isProjected(device)
      ? { deviceId: device.id, capabilityId: SWITCH, value: switchFromMode(value) }
      : { deviceId: device.id, capabilityId, value }
  ),
  capabilityWrite: (view, request) => (isProjected(view) ? toModeWrite(request) : request),
  switchWrite: tfSwitchWrite,
  recoverSwitchWrite: (snapshot, _raw, request) => tfSwitchWrite(snapshot, request),
};
