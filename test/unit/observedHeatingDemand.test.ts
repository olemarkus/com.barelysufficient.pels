import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import { ObservedDeviceStateProjection } from '../../lib/observer/observedDeviceStateProjection';

const heater: ProjectedObservedDeviceState = {
  id: 'heater', name: 'Heater', available: true, targets: [],
  binaryControl: { on: true },
  temperature: { currentTemperature: 19, target: { id: 'target_temperature', value: 21, unit: '°C' } },
  measuredPowerKw: 1, measuredPowerIsDirectMeasurement: true, measuredPowerObservedAtMs: 10,
};

function observe(
  projection: ObservedDeviceStateProjection, atMs: number, updates: Partial<ProjectedObservedDeviceState> = {},
): void {
  projection.applyDelta({
    source: 'realtime_capability', deviceId: heater.id,
    observationSeq: atMs, observedAtMs: atMs, observed: { ...heater, ...updates },
  });
}

it('counts quiet zero-draw reports during the same confirmed heating demand', () => {
  const projection = new ObservedDeviceStateProjection();
  observe(projection, 10);
  observe(projection, 20, { measuredPowerKw: 0, measuredPowerObservedAtMs: 20 });
  expect(projection.getHeatingDemandObservation(heater.id, 15)).toBeUndefined();
  expect(projection.getHeatingDemandObservation(heater.id, 100_000)).toEqual({
    targetC: 21, cumulativeEnergyKWh: 10 / 3_600_000, coveredSinceMs: 10,
  });
});

it('breaks coverage when the temperature approaches the setpoint or direct power is lost', () => {
  const projection = new ObservedDeviceStateProjection();
  observe(projection, 10);
  observe(projection, 20, {
    temperature: { currentTemperature: 20.2, target: { id: 'target_temperature', value: 21, unit: '°C' } },
  });
  expect(projection.getHeatingDemandObservation(heater.id, 20)).toBeUndefined();
  observe(projection, 30);
  expect(projection.getHeatingDemandObservation(heater.id, 30)?.coveredSinceMs).toBe(30);
  observe(projection, 40, { measuredPowerIsDirectMeasurement: false });
  observe(projection, 50);
  expect(projection.getHeatingDemandObservation(heater.id, 50)?.coveredSinceMs).toBe(50);
});

it('does not reuse positive draw observed before a device switched off', () => {
  const projection = new ObservedDeviceStateProjection();
  observe(projection, 10);
  observe(projection, 20, { binaryControl: { on: false } });
  observe(projection, 30);
  expect(projection.getHeatingDemandObservation(heater.id, 30)).toBeUndefined();
  observe(projection, 40, { measuredPowerObservedAtMs: 40 });
  expect(projection.getHeatingDemandObservation(heater.id, 40)?.coveredSinceMs).toBe(40);
});

it('integrates two power edges between samples that both read the same instantaneous level', () => {
  const projection = new ObservedDeviceStateProjection();
  observe(projection, 10);
  const first = projection.getHeatingDemandObservation(heater.id, 10);
  observe(projection, 15_010, { measuredPowerKw: 0.005, measuredPowerObservedAtMs: 15_010 });
  observe(projection, 25_010, { measuredPowerObservedAtMs: 25_010 });
  const next = projection.getHeatingDemandObservation(heater.id, 30_010);
  expect(first?.cumulativeEnergyKWh).toBe(0);
  expect(next?.cumulativeEnergyKWh).toBeCloseTo(20_000 / 3_600_000, 10);
  expect(next?.coveredSinceMs).toBe(10);
});
