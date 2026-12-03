import type { CapabilityRoute, CapabilityWrite, DeviceAdapter, SwitchWrite } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// Sensibo air conditioners and heat pumps on the Sensibo app (`com.sensibo`,
// `Sensibo` driver). The app keeps the unit's on/off under its own `se_onoff`
// (a settable boolean) and declares no `onoff`. PELS reads it as `onoff` and
// writes the unit's own `se_onoff` back. The value is the state Sensibo last
// sent the unit (by IR), and the app also sets `thermostat_mode` to `off` when
// the unit turns off and back to its last mode when it turns on. Only the
// air-conditioner driver is read this way: the Pure air purifier uses
// `se_onoff` too, but is no load PELS limits.
const SENSIBO_AC_DRIVER_ID = 'homey:app:com.sensibo:sensibo';
const VENDOR_SWITCH = 'se_onoff';
const SWITCH = 'onoff';

const isSensiboAc = (device: HomeyDeviceLike): boolean => (
  device.driverId.trim().toLowerCase() === SENSIBO_AC_DRIVER_ID
);

/** The unit's switch under the standard name, when the app declares it and no `onoff` of its own. */
function projectSensiboRead(device: HomeyDeviceLike): HomeyDeviceLike {
  if (!device.capabilities.includes(VENDOR_SWITCH) || device.capabilities.includes(SWITCH)) return device;
  const { [VENDOR_SWITCH]: entry, ...capabilitiesObj } = device.capabilitiesObj;
  // An empty entry is left out and a value that is no boolean stays as
  // reported: the read contract then rejects the switch alone, as for `onoff`.
  const renamed = entry === undefined || entry === null
    ? undefined : { ...entry, id: SWITCH, value: entry.value as boolean };
  return {
    ...device,
    capabilities: device.capabilities.map((id) => (id === VENDOR_SWITCH ? SWITCH : id)),
    capabilitiesObj: renamed === undefined ? capabilitiesObj : { ...capabilitiesObj, [SWITCH]: renamed },
  };
}

/** `device` is the accepted view: it reads `onoff` only where the projection renamed the vendor switch. */
function routeSensiboReport(device: HomeyDeviceLike, capabilityId: string, value: unknown): CapabilityRoute {
  return {
    deviceId: device.id,
    capabilityId: capabilityId === VENDOR_SWITCH && device.capabilities.includes(SWITCH) ? SWITCH : capabilityId,
    value,
  };
}

const toVendorSwitch = (request: CapabilityWrite): CapabilityWrite => (
  request.capabilityId === SWITCH ? { ...request, capabilityId: VENDOR_SWITCH } : request
);

function sensiboSwitchWrite(
  snapshot: Parameters<DeviceAdapter['switchWrite']>[0], request: CapabilityWrite,
): SwitchWrite {
  const standard = standardDeviceAdapter.switchWrite(snapshot, request);
  return standard.kind === 'write' ? { ...standard, write: toVendorSwitch(standard.write) } : standard;
}

export const sensiboAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isSensiboAc,
  projectRead: (device) => [projectSensiboRead(device)],
  routeReport: routeSensiboReport,
  capabilityWrite: (_view, request) => toVendorSwitch(request),
  switchWrite: sensiboSwitchWrite,
  recoverSwitchWrite: (snapshot, _raw, request) => sensiboSwitchWrite(snapshot, request),
};
