import { assembleActivePlansUiView, userPlanReports } from '../../lib/objectives/deferredObjectives/activePlansUiView';
import { normalizeDeferredObjectiveActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import type {
  DeferredObjectiveActivePlanRevisionV1, DeferredObjectiveActivePlanV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';

test('keeps persisted preparation plans in the recorder snapshot and out of the public view', () => {
  const user: DeferredObjectiveActivePlanV1 = {
    deviceId: 'user', deviceName: 'Heater', objectiveKind: 'temperature', targetValue: 20,
    deadlineAtMs: 21_600_000, startedAtMs: 1000, pending: true, objectiveSignature: 'temperature',
    original: null, latest: null, liveCompletion: { kind: 'unavailable' },
  };
  const preparation = {
    scheduleId: 'morning',
    occurrenceKey: '1970-01-01|06:00',
    atMs: user.deadlineAtMs,
    mode: 'Home',
  };
  const snapshot = normalizeDeferredObjectiveActivePlans({
    version: 2,
    plansByDeviceId: {
      user,
      heater: { ...user, deviceId: 'heater', preparation },
      malformed: { ...user, deviceId: 'malformed', preparation: { mode: 'Home' } },
    },
  });
  expect(snapshot.plansByDeviceId.heater?.preparation).toEqual(preparation);
  expect(snapshot.plansByDeviceId.malformed).toBeUndefined();
  const goal = {
    enabled: true, kind: 'temperature' as const, enforcement: 'soft' as const,
    targetTemperatureC: 20, deadlineAtMs: user.deadlineAtMs,
  };
  const reports = userPlanReports(snapshot, {
    status: 'resolved', settings: { objectivesByDeviceId: { user: goal, heater: { ...goal, preparation } } },
  }, () => false, () => undefined);
  const publicView = assembleActivePlansUiView(reports, undefined, () => 0, () => false);
  expect(Object.keys(publicView.plansByDeviceId)).toEqual(['user']);
});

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
  const reports = userPlanReports({ version: 2, plansByDeviceId: { ev: plan } }, {
    status: 'resolved', settings: { objectivesByDeviceId: {
      ev: { enabled: true, kind: 'energy', enforcement: 'soft', deadlineAtMs: 3000, targetEnergyKWh: 1.1 },
    } },
  }, (id) => id === 'ev' && enabled, () => undefined);
  const view = assembleActivePlansUiView(reports, undefined, () => 0, () => false);
  expect(view.plansByDeviceId.ev?.latest?.hours).toEqual(enabled ? hours : [
    { startsAtMs: 1000, endsAtMs: 2000, plannedKWh: 0.8 },
    hours[1],
  ]);
  expect(plan.latest?.hours[0]?.keepCharging).toBe(true);
  expect(view.plansByDeviceId.ev?.original?.hours[0]?.keepCharging).toBe(true);
});
