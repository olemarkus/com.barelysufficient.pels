import { resolveSmartTaskAssessment, resolveSmartTaskListStatus } from '../../packages/shared-domain/src/smartTaskCopy/listStatus';
import type { DeferredObjectiveActivePlanV1 } from '../../packages/contracts/src/deferredObjectiveActivePlans';

const plan: DeferredObjectiveActivePlanV1 = {
  objectiveKind: 'temperature', deviceId: 'heater', deviceName: 'Heater', targetValue: 24,
  deadlineAtMs: 2000, startedAtMs: 0, pending: false, objectiveSignature: 'user',
  original: null, liveCompletion: { kind: 'unavailable' },
  latest: {
    revision: 1, revisedAtMs: 0, computedFromPricesUpTo: 2000, reason: 'flow_card',
    hours: [{ startsAtMs: 500, endsAtMs: 1500, plannedKWh: 1 }],
    energyNeededKWh: 2, planStatus: 'at_risk',
  },
};

test('a pause preserves the verdict while time and progress advance independently', () => {
  const report = resolveSmartTaskAssessment(plan, true);
  expect(report).toMatchObject({ pause: 'temperature_hold', status: 'at_risk' });
  for (const now of [100, 500, 1600]) {
    expect(resolveSmartTaskListStatus({ latest: plan.latest, report }, now)).toBe('paused_temperature_hold');
  }
  expect(resolveSmartTaskAssessment({ ...plan, liveCompletion: { kind: 'satisfied' } }, true))
    .toMatchObject({ pause: null, status: 'satisfied' });
  expect(resolveSmartTaskAssessment(plan)).toMatchObject({ pause: null, status: 'at_risk' });
});

test.each([
  ['objective_device_in_sub_home', 'device_in_sub_home'],
  ['objective_device_unmanaged', 'device_unmanaged'],
  ['objective_price_feature_disabled', 'price_feature_disabled'],
  ['objective_waiting_for_plan', 'temperature_hold'],
] as const)('resolves %s and a hold once for all readers', (diagnosticReasonCode, pause) => {
  expect(resolveSmartTaskAssessment({ ...plan, diagnosticReasonCode }, true).pause).toBe(pause);
});

test.each([true, false])('an unplugged car has reached its limit (%s)', (reached) => {
  const report = resolveSmartTaskAssessment({
    ...plan, targetValue: 80, diagnosticReasonCode: 'objective_invalid_session',
    carChargeLimit: { limitValue: 70, reached },
  });
  expect(report.pause).toBe(reached ? null : 'invalid_session');
  expect(report.status).toBe(reached ? 'device_idle' : 'at_risk');
});

test('confirmed idle delivery supersedes a booked interval', () => {
  const report = resolveSmartTaskAssessment({ ...plan, liveCompletion: { kind: 'device_idle' } });
  expect(resolveSmartTaskListStatus({ report, latest: plan.latest }, 1000)).toBe('device_idle');
});
