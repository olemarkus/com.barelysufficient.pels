import type { ChargerPhasePresets } from '../../packages/contracts/src/settingsUi/devices';
import type { HomeyDeviceLike } from '../utils/types';
import type { ChargerPhaseReport } from './deviceAdapter';
import { getDeviceAdapter } from './deviceAdapterRegistry';

export function resolveChargerPhaseReport(device: HomeyDeviceLike): ChargerPhaseReport {
  return getDeviceAdapter(device).phaseReport(device);
}

/** The reported control mode of every charger in a device list that reports one. */
export function resolveChargerPhasePresets(devices: readonly HomeyDeviceLike[]): ChargerPhasePresets {
  return Object.fromEntries(devices.flatMap((device) => {
    const report = resolveChargerPhaseReport(device);
    return report.kind === 'reported' ? [[device.id, report.preset]] : [];
  }));
}
