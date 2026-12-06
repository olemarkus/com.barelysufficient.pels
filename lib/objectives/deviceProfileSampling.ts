import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { PowerTrackerState } from '../../packages/contracts/src/powerTrackerTypes';
import type { ThermalDirection } from '../../packages/contracts/src/types';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { updateObjectiveProfilesFromSnapshot } from './profiles';
import { resolveObjectiveSampleDevices } from './samples';

type DeviceProfileObservations = {
  getPowerTracker(): PowerTrackerState;
  getDeviceSurfaces(): DeviceSurfaces[];
  getDeviceDrawCoveredSince?(deviceId: string): number | undefined;
  getThermalDirection(deviceId: string): ThermalDirection;
  getOutdoorTemperatureC?(): number | undefined;
};

/** Learn from each device's measured, covered draw independently of a household power sample. */
export function samplePriceOnlyDeviceProfiles(
  source: DeviceProfileObservations, nowMs: number,
): PowerTrackerState | undefined {
  const state = source.getPowerTracker();
  const devices = source.getDeviceSurfaces().flatMap(device => {
    const drawCoveredSinceMs = source.getDeviceDrawCoveredSince?.(device.id);
    return hasObservedMeasuredPower(device) && drawCoveredSinceMs !== undefined
      ? [{ ...device, currentDrawKw: device.measuredPowerKw, drawCoveredSinceMs }] : [];
  });
  const samples = resolveObjectiveSampleDevices(devices, source.getThermalDirection);
  const next = updateObjectiveProfilesFromSnapshot(state, samples, nowMs, source.getOutdoorTemperatureC?.());
  return next !== state ? next : undefined;
}
