import type { DeviceAdapter } from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { projectPhaseNames, standardPhaseName } from '../meterPhaseNames';

// The Deye Inverter (Local) app's grid meter (`gpm.deye.solarpanel.tcp`,
// driver `deye`, `notes/native-wiring/deye-local.md`). The device publishes
// the grid power per phase as `measure_power.grid_l1` to `_l3` and the grid CT
// currents as `measure_current.ct_l1` to `_l3`. PELS reads them as L1 to L3
// under the standard names, so the main fuse sees them like any other meter's.
// A device that already declares a standard name, such as an inverter's own
// output currents, keeps it: that facet is left as the app reports it.
const DEYE_LOCAL_DRIVER_IDS: ReadonlySet<string> = new Set(['homey:app:gpm.deye.solarpanel.tcp:deye']);

const PHASES = ['l1', 'l2', 'l3'] as const;

/** One map per facet: a device missing a facet's phases still has its others read. */
const FACET_NAMES: readonly Readonly<Record<string, string>>[] = [
  Object.fromEntries(PHASES.map((phase) => [`measure_power.grid_${phase}`, `measure_power.${phase}`])),
  Object.fromEntries(PHASES.map((phase) => [`measure_current.ct_${phase}`, `measure_current.${phase}`])),
];

const isDeyeLocal = (device: HomeyDeviceLike): boolean => DEYE_LOCAL_DRIVER_IDS.has(device.driverId);

function projectDeyeLocalPhases(device: HomeyDeviceLike): HomeyDeviceLike {
  let read = device;
  for (const names of FACET_NAMES) read = projectPhaseNames(read, names);
  return read;
}

function routeDeyeLocalReport(device: HomeyDeviceLike, capabilityId: string): string {
  let id = capabilityId;
  for (const names of FACET_NAMES) id = standardPhaseName(device, names, id);
  return id;
}

export const deyeLocalGridMeterAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isDeyeLocal,
  projectRead: (device) => [projectDeyeLocalPhases(device)],
  routeReport: (device, capabilityId, value) => ({
    deviceId: device.id, capabilityId: routeDeyeLocalReport(device, capabilityId), value,
  }),
};
