import { beforeEach, expect, it, vi } from 'vitest';
import type { ResolvedDeferredObjectiveActivePlansV2 } from '../../contracts/src/deferredObjectiveActivePlans.ts';

// The active-plans recorder pushes every replan/session change as a
// `deferred_objective_active_plans_updated` realtime event carrying the
// resolved view. The handler must apply that payload to
// `state.deferredObjectiveActivePlans` (read by the Overview EV state line) and
// repaint, or revised schedules stay frozen at their bootstrap value until the
// WebView reloads.

const refreshPlanSurfaceMock = vi.fn();
const readBootstrap = vi.fn();
vi.mock('../src/ui/homey.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/homey.ts')>(),
  callApi: () => readBootstrap(),
}));

vi.mock('../src/ui/planSurfaceRefresh.ts', () => ({
  refreshPlanSurface: () => refreshPlanSurfaceMock(),
}));

import {
  applyDeferredObjectiveActivePlansPush,
  applySmartTaskBootstrap,
  captureSmartTaskSession,
  SMART_TASK_RUN_ENDED,
  fetchSmartTaskBootstrap,
} from '../src/ui/deferredObjectiveActivePlans.ts';
import { currentSmartTaskRoster, hasActiveDeadlineObjective, hasOpenSmartTask, state } from '../src/ui/state.ts';

const planFor = (deviceId: string, revision: number): ResolvedDeferredObjectiveActivePlansV2 => ({
  version: 2,
  plansByDeviceId: {
    [deviceId]: {
      liveCompletion: { kind: 'unavailable' as const },
      report: { simulation: false, status: 'on_track', pause: null, cause: null, carChargeLimit: null },
      progressDirection: 'increasing',
      deviceId,
      deviceName: 'Test EV',
      objectiveKind: 'ev_soc',
      observedValue: 37,
      targetValue: 80,
      deadlineAtMs: 0,
      startedAtMs: 0,
      pending: false,
      objectiveSignature: '',
      original: null,
      latest: {
        revision,
        revisedAtMs: 0,
        computedFromPricesUpTo: null,
        reason: 'flow_card',
        hours: [{ startsAtMs: revision * 1000, endsAtMs: (revision * 1000) + 3_600_000, plannedKWh: 3 }],
        energyNeededKWh: 5,
        planStatus: 'on_track',
      },
    },
  },
});

const liveReport = (plans: ResolvedDeferredObjectiveActivePlansV2, sequence = 1) => ({
  ...plans,
  liveUpdate: { sessionId: 'original', sequence, roster: { objectivesByDeviceId: {} } },
});

const applyReport = (report: unknown, session = captureSmartTaskSession()) => (
  applySmartTaskBootstrap({ deferredObjectiveActivePlans: report }, session)
);

beforeEach(() => {
  refreshPlanSurfaceMock.mockReset();
  readBootstrap.mockReset();
  state.smartTaskReport = undefined;
  state.smartTaskRosterFallback = null;
});

it('applies a valid sequenced push and repaints without a read', () => {
  applyReport(liveReport(planFor('ev-1', 1)));
  refreshPlanSurfaceMock.mockClear();
  const next = liveReport(planFor('ev-1', 4), 2);
  expect(applyDeferredObjectiveActivePlansPush(next)).toBe(true);
  expect(state.smartTaskReport).toStrictEqual(next);
  expect(refreshPlanSurfaceMock).toHaveBeenCalledOnce();
  expect(readBootstrap).not.toHaveBeenCalled();
});

it('marks an initial unavailable bootstrap as unavailable and accepts a later retry', async () => {
  readBootstrap.mockResolvedValueOnce({ deferredObjectiveActivePlans: null })
    .mockResolvedValueOnce({ deferredObjectiveActivePlans: liveReport(planFor('ev-1', 1)) });
  expect(state.deferredObjectiveSettingsReadState).toBe('loading');
  await fetchSmartTaskBootstrap();
  expect(state.deferredObjectiveSettingsReadState).toBe('unavailable');
  expect(currentSmartTaskRoster()).toBeNull();
  await fetchSmartTaskBootstrap();
  expect(state.deferredObjectiveSettingsReadState).toBe('ready');
});

it('keeps the accepted snapshot after malformed reports from either transport', () => {
  const valid = liveReport(planFor('ev-1', 1));
  applyReport(valid);
  refreshPlanSurfaceMock.mockClear();
  const next = liveReport(planFor('ev-1', 2), 2);
  const plan = next.plansByDeviceId['ev-1']!;
  const badPlans = [
    null,
    7,
    { ...plan, deviceId: 'other' },
    { ...plan, deadlineAtMs: Number.NaN },
    { ...plan, report: { ...plan.report, pause: 'toString' } },
    ...[
      undefined,
      { hours: [] },
      { planStatus: 'toString', hours: [] },
      { planStatus: 'on_track', hours: {} },
      { planStatus: 'on_track', hours: [null] },
      { planStatus: 'on_track', hours: [{ startsAtMs: Number.NaN, endsAtMs: 2000, plannedKWh: 3 }] },
    ].map((latest) => ({ ...plan, latest })),
  ];
  for (const raw of [
    null, undefined, 'nope', {}, { ...next, version: 1 }, planFor('ev-1', 2),
    { ...next, plansByDeviceId: 7 },
    ...badPlans.map((entry) => ({ ...next, plansByDeviceId: { 'ev-1': entry } })),
  ]) {
    expect(applyDeferredObjectiveActivePlansPush(raw)).toBe(false);
    expect(applyReport(raw)).toBe('invalid');
    expect(state.smartTaskReport).toStrictEqual(valid);
  }
  expect(refreshPlanSurfaceMock).not.toHaveBeenCalled();
});

it('keeps the accepted plans and roster together across out-of-order reads and pushes', async () => {
  const oldRoster = {
    objectivesByDeviceId: { 'ev-1': {
      kind: 'ev_soc', enabled: true, deadlineAtMs: 2000, enforcement: 'soft', targetPercent: 80,
    } },
    goalRevisionsByDeviceId: { 'ev-1': 'a'.repeat(64) },
  };
  const old = {
    ...planFor('ev-1', 1),
    liveUpdate: { sessionId: 'original', sequence: 1, roster: oldRoster },
  };
  const emptyRoster = { objectivesByDeviceId: {} };
  applyReport(old);
  const oldRequest = captureSmartTaskSession();
  expect(currentSmartTaskRoster()).toEqual(oldRoster);
  expect(applyDeferredObjectiveActivePlansPush({
    ...old,
    liveUpdate: { ...old.liveUpdate, sequence: 2, roster: { ...oldRoster, goalRevisionsByDeviceId: {} } },
  })).toBe(false);
  expect(state.deferredObjectiveSettings).toEqual(currentSmartTaskRoster());
  const changed = vi.fn();
  document.addEventListener('deferred-objectives-updated', changed);
  applyDeferredObjectiveActivePlansPush({ ...old, liveUpdate: { ...old.liveUpdate, sequence: 2 } });
  expect(changed).not.toHaveBeenCalled();
  applyDeferredObjectiveActivePlansPush({
    version: 2, plansByDeviceId: {}, liveUpdate: { sessionId: 'original', sequence: 3, roster: null },
  });
  expect(changed).toHaveBeenCalledOnce();
  document.removeEventListener('deferred-objectives-updated', changed);
  expect(currentSmartTaskRoster()).toBeNull();
  expect(state.deferredObjectiveSettingsReadState).toBe('unavailable');
  expect(hasOpenSmartTask('ev-1', 1000)).toBe(true);
  expect(hasActiveDeadlineObjective('ev-1', 1000)).toBe(true);
  applyDeferredObjectiveActivePlansPush({ ...old, liveUpdate: { ...old.liveUpdate, sequence: 4 } });
  expect(state.deferredObjectiveSettingsReadState).toBe('ready');
  expect(hasActiveDeadlineObjective('ev-1', 1000)).toBe(true);
  const ended = {
    version: 2, plansByDeviceId: {},
    liveUpdate: { sessionId: 'original', sequence: 5, roster: emptyRoster },
  };
  const onEnded = vi.fn();
  document.addEventListener(SMART_TASK_RUN_ENDED, onEnded, { once: true });
  applyDeferredObjectiveActivePlansPush({ ...old, liveUpdate: { ...old.liveUpdate, sequence: 5 } });
  expect(onEnded).not.toHaveBeenCalled();
  expect(applyDeferredObjectiveActivePlansPush({ ...ended, liveUpdate: { ...ended.liveUpdate, sequence: 6 } })).toBe(true);
  expect(onEnded).toHaveBeenCalledOnce();
  applyReport(old, oldRequest);
  expect(currentSmartTaskRoster()).toEqual(emptyRoster);
  expect(hasActiveDeadlineObjective('ev-1', 1000)).toBe(false);
  expect(state.deferredObjectiveActivePlans?.plansByDeviceId).toEqual({});

  readBootstrap.mockResolvedValue({ deferredObjectiveActivePlans: {
    ...ended, liveUpdate: { sessionId: 'restarted', sequence: 1, roster: null },
  } });
  applyReport({
    ...ended, liveUpdate: { sessionId: 'restarted', sequence: 1, roster: null },
  }, oldRequest);
  applyReport(old, oldRequest);
  expect(currentSmartTaskRoster()).toBeNull();
  expect(state.deferredObjectiveActivePlans?.plansByDeviceId).toEqual({});
  await vi.waitFor(() => expect(readBootstrap).toHaveBeenCalledOnce());
});

it('reconfirms a restart when the initial read races a pushed session', async () => {
  vi.resetModules();
  const reports = await import('../src/ui/deferredObjectiveActivePlans.ts');
  const { state: fresh } = await import('../src/ui/state.ts');
  const roster = { objectivesByDeviceId: {} };
  const make = (sessionId: string, sequence: number) => ({
    version: 2, plansByDeviceId: {}, liveUpdate: { sessionId, sequence, roster },
  });
  const session = reports.captureSmartTaskSession();
  const onEnded = vi.fn();
  document.addEventListener(reports.SMART_TASK_RUN_ENDED, onEnded, { once: true });
  readBootstrap.mockReset().mockResolvedValue({ deferredObjectiveActivePlans: make('new', 1) });
  expect(reports.applyDeferredObjectiveActivePlansPush(make('new', 2))).toBe(false);
  reports.applySmartTaskBootstrap({
    deferredObjectiveActivePlans: { ...make('old', 11), plansByDeviceId: planFor('ev-1', 1).plansByDeviceId },
  }, session);
  await vi.waitFor(() => {
    expect(fresh.deferredObjectiveActivePlans?.liveUpdate).toMatchObject({ sessionId: 'new', sequence: 2 });
  });
  expect(readBootstrap).toHaveBeenCalledTimes(2);
  expect(onEnded).toHaveBeenCalledOnce();
});

it('confirms a retained session push with backoff after transport failures', async () => {
  vi.useFakeTimers();
  try {
    vi.resetModules();
    const reports = await import('../src/ui/deferredObjectiveActivePlans.ts');
    const { state: fresh } = await import('../src/ui/state.ts');
    const make = (sessionId: string, sequence: number) => ({
      version: 2, plansByDeviceId: {},
      liveUpdate: { sessionId, sequence, roster: { objectivesByDeviceId: {} } },
    });
    readBootstrap.mockReset()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValue({ deferredObjectiveActivePlans: make('new', 1) });
    reports.applySmartTaskBootstrap({ deferredObjectiveActivePlans: make('old', 4) }, reports.captureSmartTaskSession());
    reports.applyDeferredObjectiveActivePlansPush(make('new', 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(readBootstrap).toHaveBeenCalledTimes(1);

    reports.applyDeferredObjectiveActivePlansPush(make('new', 3));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(readBootstrap).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(readBootstrap).toHaveBeenCalledTimes(2);
    expect(fresh.deferredObjectiveActivePlans?.liveUpdate?.sessionId).toBe('old');

    await vi.advanceTimersByTimeAsync(9_999);
    expect(readBootstrap).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(readBootstrap).toHaveBeenCalledTimes(3);
    expect(fresh.deferredObjectiveActivePlans?.liveUpdate).toMatchObject({ sessionId: 'new', sequence: 3 });
  } finally {
    vi.useRealTimers();
  }
});
