import type { DeviceAdapter } from '../deviceAdapter';
import { projectPhaseNames, standardPhaseName } from '../meterPhaseNames';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

// Eva Meter Reader reports RMS current in amps. Map phases A, B and C to
// the standard current capabilities used by the main fuse (notes/native-wiring/eva.md).
const STANDARD_BY_EVA: Readonly<Record<string, string>> = {
  measure_rms_current: 'measure_current.l1',
  measure_rms_current_phase_b: 'measure_current.l2',
  measure_rms_current_phase_c: 'measure_current.l3',
};

export const evaMeterReaderAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => device.driverId === 'homey:app:com.datek.eva:meter-reader',
  projectRead: (device) => [projectPhaseNames(device, STANDARD_BY_EVA)],
  routeReport: (device, capabilityId, value) => ({
    deviceId: device.id, capabilityId: standardPhaseName(device, STANDARD_BY_EVA, capabilityId), value,
  }),
};
