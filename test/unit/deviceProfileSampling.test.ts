import { DeviceProfileSampler } from '../../lib/objectives/deviceProfileSampling';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { PowerTrackerState } from '../../packages/contracts/src/powerTrackerTypes';
import { partialDouble } from '../helpers/partialDouble';

it('starts learning from measured device draw only after the device has coverage', () => {
  const sampler = new DeviceProfileSampler(() => new Map());
  const state: PowerTrackerState = {};
  const thermostat = partialDouble<DeviceSurfaces>({
    id: 'heater', deviceType: 'temperature', isEvCharger: false, measuredPowerKw: 1,
    measuredPowerIsDirectMeasurement: true,
    temperature: { currentTemperature: 20, target: { id: 'target_temperature', value: 22, unit: '°C' } },
  });
  const getDeviceDrawCoveredSince = vi.fn<() => number | undefined>(() => undefined);
  const source = {
    getPowerTracker: () => state, getDeviceSurfaces: () => [thermostat], getDeviceDrawCoveredSince,
    getThermalDirection: () => 'heating' as const,
  };
  expect(sampler.samplePriceOnly(source, 2_000)).toBeUndefined();
  expect(state.objectiveProfiles).toBeUndefined();
  getDeviceDrawCoveredSince.mockReturnValue(1_000);
  expect(sampler.samplePriceOnly(source, 2_000)?.objectiveProfiles?.heater?.lastSample.value).toBe(20);
});
