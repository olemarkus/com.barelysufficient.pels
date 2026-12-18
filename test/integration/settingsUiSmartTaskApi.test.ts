/**
 * @vitest-environment node
 */
import { bindLegacyUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { pelsHostDouble } from '../helpers/pelsHostDouble';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockSettings } from '../mocks/homey';
import {
  resolveDeferredObjectiveDeadline,
  type DeferredObjectivePlanPreviewCandidate,
} from '../../lib/objectives/deferredObjectives';
import type { DeferredObjectivePlanPreviewEstimate } from '../../packages/contracts/src/deferredObjectivePlanPreview';
import {
  cancelSettingsUiSmartTask,
  createSettingsUiSmartTask,
  getSettingsUiSmartTaskDevices,
  previewSettingsUiNewSmartTask,
  previewSettingsUiSmartTask,
  updateSettingsUiSmartTask,
} from '../../setup/settingsUiSmartTaskApi';
import { getSettingsUiDeferredObjectiveSettingsPayload } from '../../setup/settingsUiApi';

// Settings-UI smart-task lanes, through the handlers that bind and forward to
// them: edit + clear (`lib/objectives/deferredObjectives/smartTaskEditLane.ts`)
// and create (`smartTaskCreateLane.ts`). The edit lane reaches the SAME app
// methods the create_smart_task widget calls and reuses the shared
// candidate-request helpers; what is exercised here is the lanes' own contract —
// the task-must-exist guard, the echoed-deadline anti-drift rule, and the
// app-reason mapping.

const TIME_ZONE = 'Europe/Oslo';
// 2026-01-01 05:00 Oslo (04:00 UTC, winter = UTC+1). A 07:00 ready-by resolves
// to today; a 03:00 ready-by rolls to tomorrow.
const NOW_MS = Date.UTC(2026, 0, 1, 4, 0, 0);
const DEVICE_ID = 'heater-1';
const OBJECTIVE_KEY = `deferred_objective.${DEVICE_ID}`;

const buildEstimate = (
  overrides: Partial<DeferredObjectivePlanPreviewEstimate> = {},
): DeferredObjectivePlanPreviewEstimate => ({
  budgetRole: 'none',
  status: 'on_track',
  scheduledHours: [{ startsAtMs: NOW_MS + 60 * 60 * 1000, endsAtMs: (NOW_MS + 60 * 60 * 1000) + 3_600_000, plannedKWh: 2 }],
  projectedFinishAtMs: NOW_MS + 2 * 60 * 60 * 1000,
  energyEstimateKWh: 2,
  energyExpectedKWh: 1.8,
  costEstimate: 3.4,
  costUnit: 'kr',
  ...overrides,
});

const storedEntry = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  kind: 'temperature',
  enforcement: 'soft',
  targetTemperatureC: 65,
  deadlineAtMs: NOW_MS + 4 * 60 * 60 * 1000,
  ...overrides,
});

const updateBody = (overrides: Record<string, unknown> = {}) => ({
  deviceId: DEVICE_ID,
  kind: 'temperature',
  target: 70,
  readyByLocalTime: '07:00',
  ...overrides,
});

const expectedDeadline = (localTime: string): number => {
  const resolution = resolveDeferredObjectiveDeadline(NOW_MS, TIME_ZONE, localTime);
  if (resolution.deadlineAtMs === null) throw new Error('failed to resolve test deadline');
  return resolution.deadlineAtMs;
};

type HandlerContext = {
  homey: never;
  settings: MockSettings;
};

const buildContext = (app: Record<string, unknown>, withTask = true): HandlerContext => {
  const settings = new MockSettings();
  if (withTask) settings.set(OBJECTIVE_KEY, storedEntry());
  return {
    homey: {
      app: pelsHostDouble({
        resolveSmartTaskHomeScope: () => 'main',
        readUserObjectiveStore: () => bindLegacyUserObjectiveRepository(settings),
        ...app,
      }),
      clock: { getTimezone: () => TIME_ZONE },
      settings,
    } as never,
    settings,
  };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('previewSettingsUiSmartTask', () => {
  it('rejects a malformed request without calling the app', () => {
    const previewDeferredObjectivePlan = vi.fn();
    const { homey } = buildContext({ previewDeferredObjectivePlan });
    const result = previewSettingsUiSmartTask({ homey, body: { deviceId: '' } });
    expect(result).toEqual({ ok: false, reason: 'invalid_request' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('GUARDRAIL: rejects a device with no stored task as task_not_found', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey } = buildContext({ previewDeferredObjectivePlan }, false);
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'task_not_found' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('GUARDRAIL: an expired-but-not-yet-disabled task is not editable', () => {
    // The window after deadlineAtMs but before the lifecycle pass flips
    // `enabled`: a "revision" here would finalize the ended run as replaced
    // instead of letting it record as completed/missed.
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    settings.set(OBJECTIVE_KEY, storedEntry({ deadlineAtMs: NOW_MS - 60 * 1000 }));
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'task_not_found' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('GUARDRAIL: a settings read that throws is a retryable conflict, not a handler failure', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    vi.spyOn(settings, 'get').mockImplementation(() => { throw new Error('settings read failed'); });
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'write_conflict' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('GUARDRAIL: a stored-but-disabled task is not editable', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    settings.set(OBJECTIVE_KEY, storedEntry({ enabled: false }));
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'task_not_found' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('resolves the ready-by in the Homey timezone and returns server-formatted labels', () => {
    const previewDeferredObjectivePlan = vi.fn(
      (_deviceId: string, _candidate: DeferredObjectivePlanPreviewCandidate) => buildEstimate(),
    );
    const { homey } = buildContext({ previewDeferredObjectivePlan });
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toMatchObject({
      ok: true,
      deadlineAtMs: expectedDeadline('07:00'),
      deadlineLabel: expect.stringContaining('07:00'),
      scheduledWindowLabel: expect.any(String),
    });
    const candidate = previewDeferredObjectivePlan.mock
      .calls[0]![1] as DeferredObjectivePlanPreviewCandidate;
    expect(candidate).toMatchObject({
      kind: 'temperature',
      targetTemperatureC: 70,
      deadlineAtMs: expectedDeadline('07:00'),
    });
    // An edit candidate carries no rescue — the create path's `preserve`
    // policy then keeps any standing permission intact.
    expect(candidate.rescue).toBeUndefined();
  });

  it('writes no settings through the public preview handler', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    const writes: string[] = [];
    settings.on('set', (key: string) => writes.push(`set:${key}`));
    settings.on('unset', (key: string) => writes.push(`unset:${key}`));

    expect(previewSettingsUiSmartTask({ homey, body: updateBody() })).toMatchObject({ ok: true });
    expect(writes).toEqual([]);
  });

  it('merges the stored rescue permissions into the previewed candidate', () => {
    // The save path sends a rescue-less candidate and the upsert's `preserve`
    // default keeps the task's standing permissions — the preview must
    // estimate under the SAME permissions or the "If you save" readout prices
    // the draft under stricter budget/priority constraints than the persisted
    // task will actually run with.
    const previewDeferredObjectivePlan = vi.fn(
      (_deviceId: string, _candidate: DeferredObjectivePlanPreviewCandidate) => buildEstimate(),
    );
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    settings.set(OBJECTIVE_KEY, storedEntry({ rescue: { exemptFromBudget: 'always' } }));
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toMatchObject({ ok: true });
    const candidate = previewDeferredObjectivePlan.mock
      .calls[0]![1] as DeferredObjectivePlanPreviewCandidate;
    expect(candidate.rescue).toEqual({ exemptFromBudget: 'always' });
  });

  it('prices the REQUESTED permissions when the request is authoritative', () => {
    // Preview ≡ persist: an authoritative request saves with `replace`, so an
    // estimate priced under the standing set would promise a window the save
    // will not deliver — switching the budget exemption off tightens the plan.
    const previewDeferredObjectivePlan = vi.fn(
      (_deviceId: string, _candidate: DeferredObjectivePlanPreviewCandidate) => buildEstimate(),
    );
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    settings.set(OBJECTIVE_KEY, storedEntry({ rescue: { exemptFromBudget: 'always' } }));
    const result = previewSettingsUiSmartTask({
      homey,
      body: updateBody({
        exemptFromBudget: false,
        limitLowerPriorityDevices: false,
        pauseLowerPriorityDevices: false,
      }),
    });
    expect(result).toMatchObject({ ok: true });
    const candidate = previewDeferredObjectivePlan.mock
      .calls[0]![1] as DeferredObjectivePlanPreviewCandidate;
    expect(candidate.rescue).toBeUndefined();
  });

  it('rejects a relocated task before producing an estimate the save lane cannot honor', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const resolveSmartTaskHomeScope = vi.fn(() => 'sub_home');
    const { homey } = buildContext({ previewDeferredObjectivePlan, resolveSmartTaskHomeScope });
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'device_in_sub_home' });
    expect(resolveSmartTaskHomeScope).toHaveBeenCalledWith(DEVICE_ID);
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('reports a provisional ownership fence as unavailable without estimating', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const resolveSmartTaskHomeScope = vi.fn(() => 'unavailable');
    const { homey } = buildContext({ previewDeferredObjectivePlan, resolveSmartTaskHomeScope });
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('rejects an active meter source as not planned without estimating', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const resolveSmartTaskHomeScope = vi.fn(() => 'source_device');
    const { homey } = buildContext({ previewDeferredObjectivePlan, resolveSmartTaskHomeScope });
    const result = previewSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'device_not_planned' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });
});

describe('updateSettingsUiSmartTask', () => {
  it('persists the exact previewed deadline the client echoes back', () => {
    const echoed = expectedDeadline('07:00');
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ createDeferredObjective });
    const result = updateSettingsUiSmartTask({ homey, body: updateBody({ deadlineAtMs: echoed }) });
    expect(result).toEqual({ ok: true });
    expect(createDeferredObjective).toHaveBeenCalledWith(
      DEVICE_ID,
      expect.objectContaining({ deadlineAtMs: echoed, targetTemperatureC: 70 }),
      // The candidate already carries the fully-merged permission set, so the
      // write layer must not second-guess it with its whole-object `preserve`.
      'replace',
    );
  });

  it('refuses to apply a previewed edit after another goal replaces the original', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan, createDeferredObjective });
    const preview = previewSettingsUiSmartTask({ homey, body: updateBody() });
    if (!preview.ok) throw new Error('Expected a task preview');
    settings.set(OBJECTIVE_KEY, { ...storedEntry(), targetTemperatureC: 64 });

    const body = updateBody({ deadlineAtMs: preview.deadlineAtMs, expectedGoalRevision: preview.goalRevision });
    expect(updateSettingsUiSmartTask({ homey, body })).toEqual({ ok: false, reason: 'goal_changed' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('refuses the first preview and direct save when the displayed goal was replaced with the same settings', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan, createDeferredObjective });
    const goalIdentity = { version: 1, id: 'displayed', revision: 1, startsAtMs: NOW_MS };
    settings.set(OBJECTIVE_KEY, storedEntry({ goalIdentity }));
    const roster = getSettingsUiDeferredObjectiveSettingsPayload({ homey });
    expect(roster.objectivesByDeviceId[DEVICE_ID]).not.toHaveProperty('goalIdentity');
    const expectedGoalRevision = roster.goalRevisionsByDeviceId?.[DEVICE_ID];
    expect(expectedGoalRevision).toMatch(/^[a-f0-9]{64}$/);
    settings.set(OBJECTIVE_KEY, storedEntry({ goalIdentity: { ...goalIdentity, id: 'replacement' } }));

    const body = updateBody({ expectedGoalRevision });
    expect(previewSettingsUiSmartTask({ homey, body })).toEqual({ ok: false, reason: 'goal_changed' });
    expect(updateSettingsUiSmartTask({ homey, body })).toEqual({ ok: false, reason: 'goal_changed' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('rejects an echoed deadline that slipped into the past instead of rolling it forward', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ createDeferredObjective });
    const result = updateSettingsUiSmartTask({
      homey,
      body: updateBody({ deadlineAtMs: NOW_MS - 60 * 1000 }),
    });
    expect(result).toEqual({ ok: false, reason: 'deadline_passed' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('re-resolves the ready-by server-side when no previewed deadline is echoed', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ createDeferredObjective });
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: true });
    expect(createDeferredObjective).toHaveBeenCalledWith(
      DEVICE_ID,
      expect.objectContaining({ deadlineAtMs: expectedDeadline('07:00') }),
      'replace',
    );
  });

  // ─── Extra permissions ────────────────────────────────────────────────────
  //
  // `absent` and `false` are DIFFERENT on the wire, and the candidate builder
  // resolves the two against the task's standing permissions PER KEY: absent
  // keeps what stands, `true` keeps its existing mode, `false` revokes. The
  // lane then writes that resolved set verbatim (`replace`), so preview and
  // persist can't disagree.

  it('revokes a standing permission the request explicitly turns off', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey, settings } = buildContext({ createDeferredObjective });
    settings.set(OBJECTIVE_KEY, storedEntry({
      rescue: { exemptFromBudget: 'always', pauseLowerPriorityDevices: 'always' },
    }));
    const result = updateSettingsUiSmartTask({
      homey,
      body: updateBody({
        exemptFromBudget: true,
        limitLowerPriorityDevices: false,
        pauseLowerPriorityDevices: false,
      }),
    });
    expect(result).toEqual({ ok: true });
    const [, candidate, policy] = createDeferredObjective.mock.calls[0]! as unknown as [
      string, DeferredObjectivePlanPreviewCandidate, string,
    ];
    // The unchecked pause toggle is gone from the candidate AND the write is
    // authoritative, so the standing grant is actually cleared.
    expect(candidate.rescue).toEqual({ exemptFromBudget: 'always' });
    expect(policy).toBe('replace');
  });

  it('keeps a left-on permission at its existing at_risk mode instead of promoting it', () => {
    // The editor's toggles are booleans; mapping a left-alone toggle straight
    // to `'always'` would silently upgrade a conditional standing grant.
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey, settings } = buildContext({ createDeferredObjective });
    settings.set(OBJECTIVE_KEY, storedEntry({ rescue: { exemptFromBudget: 'at_risk' } }));
    const result = updateSettingsUiSmartTask({
      homey,
      body: updateBody({
        exemptFromBudget: true,
        limitLowerPriorityDevices: false,
        pauseLowerPriorityDevices: false,
      }),
    });
    expect(result).toEqual({ ok: true });
    const [, candidate] = createDeferredObjective.mock.calls[0]! as unknown as [
      string, DeferredObjectivePlanPreviewCandidate,
    ];
    expect(candidate.rescue).toEqual({ exemptFromBudget: 'at_risk' });
  });

  it('mints always for a permission turned on from off, and round-trips the third one', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ createDeferredObjective });
    const result = updateSettingsUiSmartTask({
      homey,
      body: updateBody({
        exemptFromBudget: true,
        limitLowerPriorityDevices: true,
        pauseLowerPriorityDevices: true,
      }),
    });
    expect(result).toEqual({ ok: true });
    const [, candidate] = createDeferredObjective.mock.calls[0]! as unknown as [
      string, DeferredObjectivePlanPreviewCandidate,
    ];
    expect(candidate.rescue).toEqual({
      exemptFromBudget: 'always',
      limitLowerPriorityDevices: 'always',
      pauseLowerPriorityDevices: 'always',
    });
  });

  it('GUARDRAIL: a permission the request never mentions survives the write', () => {
    // The write layer's `preserve` is a WHOLE-OBJECT fallback — it fires only
    // when the entry carries no rescue at all — so granting any one permission
    // through it would drop the rest. The per-key merge in the candidate
    // builder is what actually keeps an unmentioned grant alive.
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey, settings } = buildContext({ createDeferredObjective });
    settings.set(OBJECTIVE_KEY, storedEntry({ rescue: { pauseLowerPriorityDevices: 'always' } }));
    const result = updateSettingsUiSmartTask({
      homey,
      body: updateBody({ exemptFromBudget: true }),
    });
    expect(result).toEqual({ ok: true });
    const [, candidate] = createDeferredObjective.mock.calls[0]! as unknown as [
      string, DeferredObjectivePlanPreviewCandidate,
    ];
    expect(candidate.rescue).toEqual({
      exemptFromBudget: 'always',
      pauseLowerPriorityDevices: 'always',
    });
  });

  it('carries a standing permission through an edit that never mentions it', () => {
    // The candidate the write receives must already hold the merged set — the
    // gate's own non-destructive check (`appSmartTaskApi`) is what then keeps an
    // established grant through a degraded device read.
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey, settings } = buildContext({ createDeferredObjective });
    settings.set(OBJECTIVE_KEY, storedEntry({
      rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'always' },
    }));
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: true });
    const [, candidate] = createDeferredObjective.mock.calls[0]! as unknown as [
      string, DeferredObjectivePlanPreviewCandidate,
    ];
    expect(candidate.rescue).toEqual({
      exemptFromBudget: 'always',
      limitLowerPriorityDevices: 'always',
    });
  });

  it('GUARDRAIL: never creates a task for a device without one', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ createDeferredObjective }, false);
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'task_not_found' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('GUARDRAIL: an unreadable key list maps to retryable write_conflict, not task_not_found', () => {
    // A key list that throws must never make the UI declare a still-live task
    // "ended" — the store may hold the task even though nothing reads.
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const settings = new MockSettings();
    vi.spyOn(settings, 'getKeys').mockImplementation(() => { throw new Error('settings unavailable'); });
    const homey = {
      app: { createDeferredObjective, readUserObjectiveStore: () => bindLegacyUserObjectiveRepository(settings) },
      clock: { getTimezone: () => TIME_ZONE },
      settings,
    } as never;
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'write_conflict' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('maps a refused persist onto the retryable write_conflict lane', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: false, reason: 'write_refused' }));
    const { homey } = buildContext({ createDeferredObjective });
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'write_conflict' });
  });

  it('reports unavailable while the app is not wired', () => {
    const { homey } = buildContext({});
    (homey as { app?: unknown }).app = undefined;
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('rejects a relocated task before calling the create lane', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const resolveSmartTaskHomeScope = vi.fn(() => 'sub_home');
    const { homey } = buildContext({ createDeferredObjective, resolveSmartTaskHomeScope });
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'device_in_sub_home' });
    expect(resolveSmartTaskHomeScope).toHaveBeenCalledWith(DEVICE_ID);
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('reports a provisional ownership fence as unavailable before saving', () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const resolveSmartTaskHomeScope = vi.fn(() => 'unavailable');
    const { homey } = buildContext({ createDeferredObjective, resolveSmartTaskHomeScope });
    const result = updateSettingsUiSmartTask({ homey, body: updateBody() });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });
});

describe('cancelSettingsUiSmartTask', () => {
  it('delegates to the app cancel and reports success', () => {
    const cancelDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ cancelDeferredObjective });
    const result = cancelSettingsUiSmartTask({ homey, body: { deviceId: DEVICE_ID } });
    expect(result).toEqual({ ok: true });
    expect(cancelDeferredObjective).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('rejects a body without a deviceId', () => {
    const cancelDeferredObjective = vi.fn();
    const { homey } = buildContext({ cancelDeferredObjective });
    const result = cancelSettingsUiSmartTask({ homey, body: {} });
    expect(result).toEqual({ ok: false, reason: 'invalid_request' });
    expect(cancelDeferredObjective).not.toHaveBeenCalled();
  });

  it('passes task_not_found through', () => {
    const notFound = vi.fn(() => ({ ok: false, reason: 'task_not_found' }));
    const { homey } = buildContext({ cancelDeferredObjective: notFound });
    expect(cancelSettingsUiSmartTask({ homey, body: { deviceId: DEVICE_ID } }))
      .toEqual({ ok: false, reason: 'task_not_found' });
  });
});

describe('settings UI smart task creation', () => {
  it('offers a measured binary load as an energy task and excludes one without live power', () => {
    const binary = (id: string, measured: boolean) => ({
      id, name: id, isEvCharger: false, binaryControllable: true,
      targets: [], controlModel: 'binary',
      ...(measured ? { measuredPowerKw: 0, measuredPowerIsDirectMeasurement: true } : {}),
    });
    const getCreateSmartTaskCandidateDevices = () => ({
      state: 'ready', devices: [binary('metered', true), binary('unmetered', false)],
    });
    const { homey } = buildContext({ getCreateSmartTaskCandidateDevices }, false);
    const result = getSettingsUiSmartTaskDevices({ homey });
    expect(result).toEqual({
      state: 'ready',
      devices: [expect.objectContaining({ deviceId: 'metered', kind: 'energy', unitSymbol: 'kWh' })],
    });
  });

  it('answers unavailable, not an empty list, when the device snapshot cannot be read', () => {
    const getCreateSmartTaskCandidateDevices = () => ({ state: 'unavailable' });
    const { homey } = buildContext({ getCreateSmartTaskCandidateDevices }, false);
    expect(getSettingsUiSmartTaskDevices({ homey })).toEqual({ state: 'unavailable' });
  });

  it('previews a new task against the Homey timezone and saves the exact previewed deadline', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const createNewDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ previewDeferredObjectivePlan, createNewDeferredObjective }, false);
    const body = updateBody({ kind: 'energy', target: 10 });
    const preview = previewSettingsUiNewSmartTask({ homey, body });
    expect(preview).toMatchObject({ ok: true, deadlineAtMs: expectedDeadline('07:00') });
    if (!preview.ok) throw new Error('preview failed');
    const saved = createSettingsUiSmartTask({ homey, body: { ...body, deadlineAtMs: preview.deadlineAtMs } });
    expect(saved).toEqual({ ok: true });
    expect(createNewDeferredObjective).toHaveBeenCalledWith(
      DEVICE_ID,
      expect.objectContaining({ deadlineAtMs: preview.deadlineAtMs, targetEnergyKWh: 10 }),
    );
  });

  it('passes only the permissions the form named, so the preview prices what is saved', () => {
    const createNewDeferredObjective = vi.fn(() => ({ ok: true }));
    const { homey } = buildContext({ createNewDeferredObjective }, false);
    expect(createSettingsUiSmartTask({ homey, body: updateBody() })).toEqual({ ok: true });
    const [, candidate] = createNewDeferredObjective.mock.calls[0] as unknown as [
      string, DeferredObjectivePlanPreviewCandidate,
    ];
    expect(candidate.rescue).toBeUndefined();
  });

  it('answers task_exists when the app refuses a create over an open task', () => {
    const createNewDeferredObjective = vi.fn(() => ({ ok: false, reason: 'task_exists' }));
    const { homey } = buildContext({ createNewDeferredObjective }, false);
    expect(createSettingsUiSmartTask({ homey, body: updateBody() }))
      .toEqual({ ok: false, reason: 'task_exists' });
  });

  it('refuses a preview for a device with a paused task, which is still open', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    settings.set(OBJECTIVE_KEY, storedEntry({ enabled: false }));
    expect(previewSettingsUiNewSmartTask({ homey, body: updateBody() }))
      .toEqual({ ok: false, reason: 'task_exists' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('previews over a finished run, which is no longer open', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan });
    settings.set(OBJECTIVE_KEY, storedEntry({ enabled: false, deadlineAtMs: NOW_MS - 60 * 60 * 1000 }));
    expect(previewSettingsUiNewSmartTask({ homey, body: updateBody() })).toMatchObject({ ok: true });
  });

  it('previews from the per-device keys alone, whatever else the settings hold', () => {
    // An outside writer once stored a roster under the retired plural key; that
    // must neither read as an open task nor block the preview.
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan }, false);
    settings.set('deferred_objectives', { objectivesByDeviceId: { [DEVICE_ID]: storedEntry() } });
    expect(previewSettingsUiNewSmartTask({ homey, body: updateBody() })).toMatchObject({ ok: true });
  });

  it('GUARDRAIL: a preview over an unreadable task store is a retryable conflict, never a free device', () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { homey, settings } = buildContext({ previewDeferredObjectivePlan }, false);
    vi.spyOn(settings, 'getKeys').mockImplementation(() => { throw new Error('settings unavailable'); });
    expect(previewSettingsUiNewSmartTask({ homey, body: updateBody() }))
      .toEqual({ ok: false, reason: 'write_conflict' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });
});


describe('shared smart-task host availability', () => {
  it.each([
    previewSettingsUiNewSmartTask, createSettingsUiSmartTask,
    previewSettingsUiSmartTask, updateSettingsUiSmartTask, cancelSettingsUiSmartTask,
  ])('returns unavailable from every lane before reading settings when the app is absent', (handler) => {
    const settings = new MockSettings();
    const getKeys = vi.spyOn(settings, 'getKeys');
    const homey = { settings, clock: { getTimezone: () => TIME_ZONE } };
    expect(handler({ homey, body: updateBody() })).toEqual({ ok: false, reason: 'unavailable' });
    expect(getKeys).not.toHaveBeenCalled();
  });

  it('preserves the retryable startup reason from both create and edit writes', () => {
    const { homey } = buildContext({
      createNewDeferredObjective: () => ({ ok: false, reason: 'unavailable' }),
      createDeferredObjective: () => ({ ok: false, reason: 'unavailable' }),
    });
    expect(createSettingsUiSmartTask({ homey, body: updateBody() }))
      .toEqual({ ok: false, reason: 'unavailable' });
    expect(updateSettingsUiSmartTask({ homey, body: updateBody() }))
      .toEqual({ ok: false, reason: 'unavailable' });
  });
});
