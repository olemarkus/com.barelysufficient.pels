import { assembleActivePlansUiView, userPlanReports } from '../../lib/objectives/deferredObjectives/activePlansUiView';
import { normalizeDeferredObjectiveActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { planningGoalKey, type RecordedDevicePlan } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import type {
  DeferredObjectiveActivePlanRevisionV1, DeferredObjectiveActivePlanV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { allocationContextFixture } from '../helpers/activePlanFixtures';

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
  const publicView = assembleActivePlansUiView(reports, undefined, () => 0, () => false, { simulation: false, devices: [] });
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
  const view = assembleActivePlansUiView(reports, undefined, () => 0, () => false, { simulation: false, devices: [] });
  expect(view.plansByDeviceId.ev?.latest?.hours).toEqual(enabled ? hours : [
    { startsAtMs: 1000, endsAtMs: 2000, plannedKWh: 0.8 },
    hours[1],
  ]);
  expect(plan.latest?.hours[0]?.keepCharging).toBe(true);
  expect(view.plansByDeviceId.ev?.original?.hours[0]?.keepCharging).toBe(true);
});

describe('plans for an imported goal', () => {
  const cutoverAtMs = 1000;
  const goal = {
    enabled: true, kind: 'energy', enforcement: 'soft', deadlineAtMs: 3000, targetEnergyKWh: 2,
    goalIdentity: { version: 1, id: 'imported-energy-goal', revision: 1, startsAtMs: cutoverAtMs },
  } satisfies StoredObjectiveEntry;
  const legacy: DeferredObjectiveActivePlanRevisionV1 = {
    revision: 1, revisedAtMs: 500, computedFromPricesUpTo: goal.deadlineAtMs,
    reason: 'flow_card', hours: [], energyNeededKWh: 2, planStatus: 'on_track',
  };
  const firstCanonical = { ...legacy, revision: 2, revisedAtMs: 1500 };
  const latest = { ...legacy, revision: 3, revisedAtMs: 2000, energyNeededKWh: 1.8 };
  const goalKey = planningGoalKey(goal);
  const record = {
    deviceId: 'ev', deviceName: 'EV', objectiveKind: goal.kind, targetValue: goal.targetEnergyKWh,
    deadlineAtMs: goal.deadlineAtMs, startedAtMs: legacy.revisedAtMs, pending: false, objectiveSignature: 'energy',
    original: legacy, latest, history: [firstCanonical, legacy], liveCompletion: { kind: 'unmet', status: 'on_track' },
    authority: {
      version: 1, deviceId: 'ev', revision: latest.revision, revisedAtMs: latest.revisedAtMs,
      context: allocationContextFixture('energy'), goals: [goalKey], actions: [],
    },
  } satisfies RecordedDevicePlan;
  const viewOf = (plan: RecordedDevicePlan) => {
    const reports = userPlanReports({ version: 2, plansByDeviceId: { ev: plan } }, {
      status: 'resolved', settings: { objectivesByDeviceId: { ev: goal } },
    }, () => false, () => undefined);
    return assembleActivePlansUiView(reports, undefined, () => 0.2, () => false, { simulation: false, devices: [] }).plansByDeviceId.ev;
  };

  test.each([true, false])('shows the current revision and energy credit with canonical history (%s)', (hasHistory) => {
    const view = viewOf({ ...record, history: hasHistory ? record.history : [legacy] });
    expect(view).toMatchObject({
      startedAtMs: cutoverAtMs, original: hasHistory ? firstCanonical : latest, latest, deliveredKWh: 0.2,
    });
    expect(view?.history ?? []).toEqual(hasHistory ? [firstCanonical] : []);
    expect(record.original).toEqual(legacy);
  });

  test('keeps stale singleton records outside the imported goal when authority is absent or mismatched', () => {
    const { authority, ...legacyRecord } = record;
    expect(viewOf({ ...legacyRecord, latest: legacy })).toBeUndefined();
    expect(viewOf({ ...record, authority: { ...authority, goals: ['different-goal'] } })).toBeUndefined();
  });
});
