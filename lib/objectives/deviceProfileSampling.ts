import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { PowerTrackerState } from '../../packages/contracts/src/powerTrackerTypes';
import type { ThermalDirection } from '../../packages/contracts/src/types';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { updateObjectiveProfilesFromSnapshot } from './profiles';
import { resolveObjectiveSampleDevices, type ObjectiveSampleDevice } from './samples';
import { SustainableHeatingPowerLearner } from './sustainableHeatingPower';
import type { HeatingDemandObservation } from '../ports/heatingDemandObservation';

type DeviceProfileObservations = {
  getPowerTracker(): PowerTrackerState;
  getDeviceSurfaces(): DeviceSurfaces[];
  getDeviceDrawCoveredSince?(deviceId: string): number | undefined;
  getThermalDirection(deviceId: string): ThermalDirection;
  getOutdoorTemperatureC?(): number | undefined;
};

/** One profile sampler per home, shared by the meter and device-only clocks. */
export class DeviceProfileSampler {
  private readonly heatingPower = new SustainableHeatingPowerLearner();

  constructor(private readonly readHeatingDemand: (
    nowMs: number, deviceIds: ReadonlySet<string>,
  ) => ReadonlyMap<string, HeatingDemandObservation>) {}

  sample(
    state: PowerTrackerState, devices: ObjectiveSampleDevice[], nowMs: number, outdoorTemperatureC: number | undefined,
  ): PowerTrackerState {
    const profiled = updateObjectiveProfilesFromSnapshot(state, devices, nowMs, outdoorTemperatureC);
    const deviceIds = new Set(devices.map(({ id }) => id));
    return this.heatingPower.sample(profiled, this.readHeatingDemand(nowMs, deviceIds), nowMs);
  }

  /** Learn from each device's measured, covered draw independently of a household power sample. */
  samplePriceOnly(source: DeviceProfileObservations, nowMs: number): PowerTrackerState | undefined {
    const state = source.getPowerTracker();
    const devices = source.getDeviceSurfaces().flatMap(device => {
      const drawCoveredSinceMs = source.getDeviceDrawCoveredSince?.(device.id);
      return hasObservedMeasuredPower(device) && drawCoveredSinceMs !== undefined
        ? [{ ...device, currentDrawKw: device.measuredPowerKw, drawCoveredSinceMs }] : [];
    });
    const samples = resolveObjectiveSampleDevices(devices, source.getThermalDirection);
    const next = this.sample(state, samples, nowMs, source.getOutdoorTemperatureC?.());
    return next !== state ? next : undefined;
  }
}
