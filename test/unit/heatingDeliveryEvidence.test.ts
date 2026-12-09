import { HeatingDeliveryEvidence } from '../../lib/plan/taskDeliveryControl';
import type { DeviceExecutionState } from '../../lib/planContract/deviceExecutionState';
import type { PlanServiceDeps } from '../../lib/plan/planServiceDeps';
import { noPlanServiceObservedReads } from '../helpers/observedDeviceReadsDouble';
import { partialDouble } from '../helpers/partialDouble';
import { executionStateFixture } from '../utils/deviceStatusFixture';
import type { DevicePlan, DevicePlanDevice } from '../../lib/plan/planTypes';
import { buildPlanDevice, buildPlanMeta, fixtureControlPosture } from '../utils/planTestUtils';

const heater = () => buildPlanDevice({
  id: 'heater', deviceType: 'temperature', currentTemperature: 19, currentTarget: 21, plannedTarget: 21,
  control: fixtureControlPosture({ controllable: true }),
});

const plan = (device: DevicePlanDevice, meta: DevicePlan['meta'] = buildPlanMeta()): DevicePlan => ({
  devices: [device], meta, inverterDecisions: [], chargingPhaseDecisions: [], storageReleases: [],
});

const demand = { targetC: 21, cumulativeEnergyKWh: 0.2, coveredSinceMs: 10 };

it('keeps uninterrupted plan coverage across equivalent publications', () => {
  const evidence = new HeatingDeliveryEvidence();
  evidence.publish(plan(heater()), 15, false);
  evidence.publish(plan(heater()), 20, false);
  expect(evidence.read('heater', demand)).toEqual({ ...demand, coveredSinceMs: 15 });
  expect(evidence.read('heater', { ...demand, coveredSinceMs: 30 })?.coveredSinceMs).toBe(30);
  expect(evidence.read('heater', { ...demand, targetC: 22 })).toBeUndefined();
});

it('cuts coverage after a capacity or budget limit between learning ticks', () => {
  const evidence = new HeatingDeliveryEvidence();
  evidence.publish(plan(heater()), 15, false);
  evidence.publish(plan({ ...heater(), plannedState: 'shed', reason: { code: 'capacity' } }), 20, false);
  evidence.publish(plan(heater()), 25, false);
  expect(evidence.read('heater', demand)?.coveredSinceMs).toBe(25);
  evidence.publish(plan({ ...heater(), reason: { code: 'daily_budget' } }), 30, false);
  expect(evidence.read('heater', demand)).toBeUndefined();
  evidence.publish(plan(heater()), 35, false);
  expect(evidence.read('heater', demand)?.coveredSinceMs).toBe(35);
});

it('requires explicit price-only temperature control and cuts coverage on a mode generation change', () => {
  const evidence = new HeatingDeliveryEvidence();
  const priceOnly = { operatingMode: 'price_only', powerIsMeasured: false, generation: 2 } as const;
  evidence.publish(plan(heater()), 15, false);
  evidence.publish(plan(heater(), priceOnly), 20, false);
  expect(evidence.read('heater', demand)).toBeUndefined();
  evidence.publish(plan({ ...heater(), priceOnlyControl: 'temperature' }, priceOnly), 25, false);
  expect(evidence.read('heater', demand)?.coveredSinceMs).toBe(25);
  evidence.publish(plan({ ...heater(), priceOnlyControl: 'temperature' }, { ...priceOnly, generation: 3 }), 30, false);
  expect(evidence.read('heater', demand)?.coveredSinceMs).toBe(30);
});

it('breaks coverage when a control command is pending or the plan is simulated', () => {
  const evidence = new HeatingDeliveryEvidence();
  evidence.publish(plan(heater()), 15, false);
  evidence.publish(plan({ ...heater(), binaryCommandPending: true }), 20, false);
  evidence.publish(plan(heater()), 25, false);
  expect(evidence.read('heater', demand)?.coveredSinceMs).toBe(25);
  evidence.publish(plan(heater()), 30, true);
  expect(evidence.read('heater', demand)).toBeUndefined();
});

it('cuts learning coverage across a live interruption without a different published decision', () => {
  const evidence = new HeatingDeliveryEvidence();
  const device = heater();
  const published = plan(device, { ...buildPlanMeta(), operatingMode: 'metered', generation: 1 });
  const fixture: DeviceExecutionState = { ...executionStateFixture(device), targetProgress: 'settled' };
  const getDeviceExecutionStates = vi.fn(() => new Map([[device.id, { ...fixture }]]));
  const deps = partialDouble<PlanServiceDeps>({
    homeId: 'main',
    readOperatingMode: () => ({ mode: 'metered', generation: 1 }),
    getCapacityDryRun: () => false,
    observed: { ...noPlanServiceObservedReads, getHeatingDemandObservation: () => demand },
    planEngine: partialDouble<PlanServiceDeps['planEngine']>({ getDeviceExecutionStates }),
  });
  const deviceIds = new Set([device.id]);

  evidence.publish(published, 15, false);
  expect(evidence.readForSample(published, deviceIds, 20, deps).get(device.id)?.coveredSinceMs).toBe(15);
  getDeviceExecutionStates.mockReturnValueOnce(new Map([[device.id, { ...fixture, targetProgress: 'pending' }]]));
  expect(evidence.readForSample(published, deviceIds, 25, deps).size).toBe(0);
  expect(evidence.readForSample(published, deviceIds, 30, deps).get(device.id)?.coveredSinceMs).toBe(25);
});
