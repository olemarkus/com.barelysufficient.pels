import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedDeferredObjectiveActivePlansV2 } from '../../contracts/src/deferredObjectiveActivePlans.ts';

// The active-plans recorder pushes every replan/session change as a
// `deferred_objective_active_plans_updated` realtime event carrying the
// resolved view. The handler must apply that payload to
// `state.deferredObjectiveActivePlans` (read by the Overview EV state line) and
// repaint, or revised schedules stay frozen at their bootstrap value until the
// WebView reloads.

const refreshPlanSurfaceMock = vi.fn();
const readBootstrap = vi.fn();
const readRoster = vi.fn();
vi.mock('../src/ui/homey.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/homey.ts')>(),
  callApi: () => readBootstrap(),
  getApiReadModel: () => readRoster(),
}));

vi.mock('../src/ui/planSurfaceRefresh.ts', () => ({
  refreshPlanSurface: () => refreshPlanSurfaceMock(),
}));

import {
  coerceDeferredObjectiveActivePlans,
  applyDeferredObjectiveActivePlansPush,
  applySmartTaskBootstrap,
  captureSmartTaskSession,
  hasFinishedSmartTask,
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

beforeEach(() => {
  refreshPlanSurfaceMock.mockReset();
  state.deferredObjectiveActivePlans = null;
});

afterEach(() => {
  state.deferredObjectiveActivePlans = null;
});

describe('coerceDeferredObjectiveActivePlans', () => {
  it('returns null for non-object / missing-shape raw values', () => {
    expect(coerceDeferredObjectiveActivePlans(undefined)).toBeNull();
    expect(coerceDeferredObjectiveActivePlans(null)).toBeNull();
    expect(coerceDeferredObjectiveActivePlans('nope')).toBeNull();
    expect(coerceDeferredObjectiveActivePlans({})).toBeNull();
    expect(coerceDeferredObjectiveActivePlans({ plansByDeviceId: 7 })).toBeNull();
  });

  it('returns null when the version literal does not match the recognised schema', () => {
    const stale = { ...planFor('ev-1', 1), version: 3 };
    expect(coerceDeferredObjectiveActivePlans(stale)).toBeNull();
  });

  it('passes through a well-formed payload, preserving nested fields', () => {
    const raw = planFor('ev-1', 2);
    const result = coerceDeferredObjectiveActivePlans(raw);
    expect(result).not.toBeNull();
    expect(result?.version).toBe(2);
    expect(result?.plansByDeviceId['ev-1']).toStrictEqual(raw.plansByDeviceId['ev-1']);
    expect(result?.plansByDeviceId['ev-1']?.latest?.revision).toBe(2);
  });

  it('migrates legacy hourly plans through the shared version boundary', () => {
    const raw = planFor('ev-1', 1);
    const plan = raw.plansByDeviceId['ev-1']!;
    const result = coerceDeferredObjectiveActivePlans({
      version: 1,
      plansByDeviceId: { 'ev-1': { ...plan, latest: {
        ...plan.latest, hours: [{ startsAtMs: 1000, plannedKWh: 3 }],
      } } },
    });
    expect(result?.version).toBe(2);
    expect(result?.plansByDeviceId['ev-1']?.latest?.hours[0]).toMatchObject({
      startsAtMs: 1000, endsAtMs: 1000 + 3_600_000, plannedKWh: 3,
    });
  });

  it('rejects a malformed assessment instead of using the saved booking', () => {
    const plan = planFor('ev-1', 1).plansByDeviceId['ev-1']!;
    const tampered = { ...plan, report: { ...plan.report, pause: 'toString' } };
    expect(coerceDeferredObjectiveActivePlans({ version: 2, plansByDeviceId: { ev: tampered } })?.plansByDeviceId)
      .toEqual({});
  });

  it('filters out non-object per-device entries', () => {
    const raw = planFor('ev-1', 2);
    const tampered = {
      version: 2 as const,
      plansByDeviceId: { ...raw.plansByDeviceId, 'ev-bad': 7 as unknown },
    };
    const result = coerceDeferredObjectiveActivePlans(tampered);
    expect(result).not.toBeNull();
    expect(Object.keys(result?.plansByDeviceId ?? {})).toEqual(['ev-1']);
  });

  it.each([
    ['hours that are not an array', { planStatus: 'on_track', hours: {} }],
    ['an hour with no start', { planStatus: 'on_track', hours: [null] }],
    ['an hour with a non-finite start', { planStatus: 'on_track', hours: [{ startsAtMs: Number.NaN, endsAtMs: (Number.NaN) + 3_600_000 }] }],
    // Not `null` (not yet planned): the smart-task row reads `latest.planStatus`.
    ['no revision at all', undefined],
    // The smart-task row would otherwise count it "on track".
    ['a revision with no verdict', { hours: [] }],
    ['a revision with an unknown verdict', { planStatus: 'toString', hours: [] }],
  ])('drops a plan with %s, which the Overview EV line would walk', (_case, latest) => {
    const raw = planFor('ev-1', 2);
    const tampered = {
      version: 2 as const,
      plansByDeviceId: { ...raw.plansByDeviceId, 'ev-bad': { ...raw.plansByDeviceId['ev-1'], latest } as unknown },
    };
    expect(Object.keys(coerceDeferredObjectiveActivePlans(tampered)?.plansByDeviceId ?? {})).toEqual(['ev-1']);
  });

  it('drops a plan with a non-finite deadline, which the Overview smart-task row shows', () => {
    const raw = planFor('ev-1', 2);
    const tampered = {
      version: 2 as const,
      plansByDeviceId: {
        ...raw.plansByDeviceId,
        'ev-bad': { ...raw.plansByDeviceId['ev-1'], deadlineAtMs: Number.NaN } as unknown,
      },
    };
    expect(Object.keys(coerceDeferredObjectiveActivePlans(tampered)?.plansByDeviceId ?? {})).toEqual(['ev-1']);
  });
});

describe('applyDeferredObjectiveActivePlansPush', () => {
  it('applies the pushed plans to state and repaints the plan surface, without a read', () => {
    applyDeferredObjectiveActivePlansPush(planFor('ev-1', 3));
    expect(state.deferredObjectiveActivePlans?.plansByDeviceId['ev-1']?.latest?.revision).toBe(3);
    expect(refreshPlanSurfaceMock).toHaveBeenCalledTimes(1);
  });

  it('replaces a stale bootstrap value with the freshly revised plan', () => {
    state.deferredObjectiveActivePlans = planFor('ev-1', 1);
    applyDeferredObjectiveActivePlansPush(planFor('ev-1', 4));
    expect(state.deferredObjectiveActivePlans?.plansByDeviceId['ev-1']?.latest?.revision).toBe(4);
  });

  it('drops the plan of a task that ended when the push no longer carries it', () => {
    state.deferredObjectiveActivePlans = planFor('ev-1', 1);
    applyDeferredObjectiveActivePlansPush({ version: 2, plansByDeviceId: {} });
    expect(state.deferredObjectiveActivePlans?.plansByDeviceId).toEqual({});
  });

  it('validates the payload as it validates the bootstrap: a malformed push clears state', () => {
    state.deferredObjectiveActivePlans = planFor('ev-1', 1);
    applyDeferredObjectiveActivePlansPush({ version: 3, plansByDeviceId: {} });
    expect(state.deferredObjectiveActivePlans).toBeNull();
    expect(refreshPlanSurfaceMock).toHaveBeenCalledTimes(1);
  });
});

it('keeps the accepted plans and roster together across out-of-order reads and pushes', async () => {
  const { loadDeferredObjectiveSettings } = await import('../src/ui/deferredObjectiveSettings.ts');
  readRoster.mockResolvedValueOnce({ objectivesByDeviceId: {} });
  const slowRead = loadDeferredObjectiveSettings();
  const opening = captureSmartTaskSession();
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
  applySmartTaskBootstrap(old, opening);
  await slowRead;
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
  const current = state.deferredObjectiveActivePlans;
  expect(hasFinishedSmartTask(current, current)).toBe(false);
  expect(applyDeferredObjectiveActivePlansPush(ended)).toBe(true);
  expect(hasFinishedSmartTask(current, state.deferredObjectiveActivePlans)).toBe(true);
  applySmartTaskBootstrap(old, oldRequest);
  expect(currentSmartTaskRoster()).toEqual(emptyRoster);
  expect(hasActiveDeadlineObjective('ev-1', 1000)).toBe(false);
  expect(state.deferredObjectiveActivePlans?.plansByDeviceId).toEqual({});

  applySmartTaskBootstrap({
    ...ended, liveUpdate: { sessionId: 'restarted', sequence: 1, roster: null },
  }, oldRequest);
  applySmartTaskBootstrap(old, oldRequest);
  expect(currentSmartTaskRoster()).toBeNull();
  expect(state.deferredObjectiveActivePlans?.plansByDeviceId).toEqual({});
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
  reports.applySmartTaskBootstrap({ ...make('old', 11), plansByDeviceId: planFor('ev-1', 1).plansByDeviceId }, session);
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
    reports.applySmartTaskBootstrap(make('old', 4), reports.captureSmartTaskSession());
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
