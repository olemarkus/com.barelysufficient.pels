import { assembleActivePlansUiView } from '../../lib/objectives/deferredObjectives/activePlansUiView';
import type {
  DeferredObjectiveActivePlanRevisionV1, DeferredObjectiveActivePlanV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';

test.each([true, false])('publishes live continuity only while preferred (%s)', (enabled) => {
  const hours: DeferredObjectiveActivePlanRevisionV1['hours'] = [
    { startsAtMs: 1000, endsAtMs: 2000, plannedKWh: 0.8, keepCharging: true },
    { startsAtMs: 2000, endsAtMs: 3000, plannedKWh: 0.3 },
  ];
  const revision: DeferredObjectiveActivePlanRevisionV1 = {
    revision: 1, revisedAtMs: 1000, computedFromPricesUpTo: 3000, reason: 'flow_card',
    hours, energyNeededKWh: 1.1, planStatus: 'on_track',
  };
  const plan: DeferredObjectiveActivePlanV1 = {
    deviceId: 'ev', deviceName: 'EV', objectiveKind: 'energy', targetValue: 1.1,
    deadlineAtMs: 3000, startedAtMs: 1000, pending: false, objectiveSignature: 'energy',
    original: revision, latest: revision, liveCompletion: { kind: 'unmet', status: 'on_track' },
  };
  const view = assembleActivePlansUiView(
    { version: 2, plansByDeviceId: { ev: plan } }, undefined, () => 0, (id) => id === 'ev' && enabled,
  );
  expect(view.plansByDeviceId.ev?.latest?.hours).toEqual(enabled ? hours : [
    { startsAtMs: 1000, endsAtMs: 2000, plannedKWh: 0.8 },
    hours[1],
  ]);
  expect(plan.latest?.hours[0]?.keepCharging).toBe(true);
  expect(view.plansByDeviceId.ev?.original?.hours[0]?.keepCharging).toBe(true);
});
