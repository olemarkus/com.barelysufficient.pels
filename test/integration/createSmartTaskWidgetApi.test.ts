/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveDeferredObjectiveDeadline,
  type DeferredObjectivePlanPreviewCandidate,
} from '../../lib/objectives/deferredObjectives';
import type { DeferredObjectivePlanPreviewEstimate } from '../../packages/contracts/src/deferredObjectivePlanPreview';
import type {
  CreateSmartTaskCandidateDevice,
  CreateSmartTaskHostApi,
} from '../../packages/contracts/src/widgetHostApi';
import {
  createCreateSmartTask,
  getCreateSmartTaskDevices,
  getCreateSmartTaskQuickTargets,
  previewCreateSmartTask,
} from '../../widgets/create_smart_task/src/api';

// The widget routes bind the app and clock and forward to the widget create
// lane (`lib/objectives/deferredObjectives/smartTaskWidgetCreateLane.ts`), which
// these tests pin through the routes.

const TIME_ZONE = 'Europe/Oslo';
// 2026-01-01 05:00 Oslo (04:00 UTC, winter = UTC+1). A 07:00 ready-by resolves
// to today; a 03:00 ready-by rolls to tomorrow.
const NOW_MS = Date.UTC(2026, 0, 1, 4, 0, 0);

const buildEstimate = (overrides: Partial<DeferredObjectivePlanPreviewEstimate> = {}): DeferredObjectivePlanPreviewEstimate => ({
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

// The host serves the planner's runtime view: resolved identity, no inventory
// class.
const evDevice: CreateSmartTaskCandidateDevice = {
  available: true,
  id: 'ev-1',
  name: 'Driveway',
  targets: [],
  binaryControl: { on: false },
  isEvCharger: true,
  binaryControllable: true,
};

type AppMock = {
  getCreateSmartTaskCandidateDevices: ReturnType<typeof vi.fn>;
  resolveSmartTaskHomeScope: ReturnType<typeof vi.fn>;
  previewDeferredObjectivePlan: ReturnType<typeof vi.fn>;
  previewSmartTaskQuickTargets: ReturnType<typeof vi.fn>;
  createDeferredObjective: ReturnType<typeof vi.fn>;
};

const buildContext = (app: Partial<AppMock>) => ({
  homey: {
    // `AppMock` is a deliberate partial of the host API; cast at the seam so the
    // widget entry points receive the `CreateSmartTaskHostApi`-shaped context.
    app: {
      resolveSmartTaskHomeScope: vi.fn(() => 'main'),
      getCreateSmartTaskCandidateDevices: vi.fn(() => ({
        state: 'ready', devices: [evDevice, { ...evDevice, id: 'heater-1' }],
      })),
      ...app,
    } as unknown as CreateSmartTaskHostApi,
    clock: { getTimezone: () => TIME_ZONE },
  },
});

const expectedDeadline = (localTime: string): number => {
  const resolution = resolveDeferredObjectiveDeadline(NOW_MS, TIME_ZONE, localTime);
  if (resolution.deadlineAtMs === null) throw new Error('failed to resolve test deadline');
  return resolution.deadlineAtMs;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('getCreateSmartTaskDevices', () => {
  it('builds the device payload from the runtime-planned candidate snapshot', async () => {
    const getCreateSmartTaskCandidateDevices = vi.fn(() => ({
      state: 'ready' as const,
      devices: [evDevice],
    }));
    const payload = await getCreateSmartTaskDevices(buildContext({ getCreateSmartTaskCandidateDevices }));
    expect(getCreateSmartTaskCandidateDevices).toHaveBeenCalledOnce();
    if (payload.state !== 'ready') throw new Error('expected ready');
    expect(payload.devices[0]).toMatchObject({ deviceId: 'ev-1', kind: 'ev_soc', unitSymbol: '%' });
  });

  it('returns an error when the app method is missing', async () => {
    const payload = await getCreateSmartTaskDevices({ homey: {} });
    expect(payload.state).toBe('error');
  });

  it('returns a retryable load error for transient Main authority, not a calm empty state', async () => {
    const getCreateSmartTaskCandidateDevices = vi.fn(() => ({ state: 'unavailable' as const }));
    const payload = await getCreateSmartTaskDevices(buildContext({ getCreateSmartTaskCandidateDevices }));
    expect(payload.state).toBe('error');
  });
});

describe('previewCreateSmartTask', () => {
  it('rejects a malformed candidate without calling the app', async () => {
    const previewDeferredObjectivePlan = vi.fn();
    const result = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 'eighty', readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_request' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('rejects an invalid ready-by time', async () => {
    const previewDeferredObjectivePlan = vi.fn();
    const result = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '25:99' },
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_request' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range target without calling the app (parity with create)', async () => {
    const previewDeferredObjectivePlan = vi.fn();
    const result = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      // 150% is shape-valid (finite number) but out of the 1..100 battery range.
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 150, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_candidate' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('reports unavailable when the preview app method is missing', async () => {
    const result = await previewCreateSmartTask({
      ...buildContext({}),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('rejects a sub-home device before producing an optimistic preview', async () => {
    const resolveSmartTaskHomeScope = vi.fn(() => 'sub_home');
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const result = await previewCreateSmartTask({
      ...buildContext({ resolveSmartTaskHomeScope, previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'device_in_sub_home' });
    expect(resolveSmartTaskHomeScope).toHaveBeenCalledWith('ev-1');
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('reports transient ownership fences as unavailable, not relocation', async () => {
    const resolveSmartTaskHomeScope = vi.fn(() => 'unavailable');
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const result = await previewCreateSmartTask({
      ...buildContext({ resolveSmartTaskHomeScope, previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('rejects an active meter source as not planned before previewing', async () => {
    const resolveSmartTaskHomeScope = vi.fn(() => 'source_device');
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const result = await previewCreateSmartTask({
      ...buildContext({ resolveSmartTaskHomeScope, previewDeferredObjectivePlan }),
      body: { deviceId: 'meter-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'device_not_planned' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('resolves the ready-by to a deadline and forwards the candidate', async () => {
    let received: { deviceId: string; candidate: DeferredObjectivePlanPreviewCandidate } | null = null;
    const previewDeferredObjectivePlan = vi.fn((deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate) => {
      received = { deviceId, candidate };
      return buildEstimate();
    });
    const result = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    if (!result.ok) throw new Error('expected ok preview');
    const deadline = expectedDeadline('07:00');
    expect(result.deadlineAtMs).toBe(deadline);
    expect(result.estimate.costEstimate).toBe(3.4);
    expect(result.deadlineLabel).toMatch(/\d{2}:\d{2}/);
    // Scheduled window is formatted server-side in the Homey TZ (Oslo). The
    // single estimate interval spans 06:00–07:00 Oslo.
    expect(result.scheduledWindowLabel).toBe('06:00–07:00');
    expect(received).not.toBeNull();
    expect(received!.deviceId).toBe('ev-1');
    expect(received!.candidate).toEqual({
      kind: 'ev_soc',
      enforcement: 'soft',
      targetPercent: 80,
      deadlineAtMs: deadline,
    });
  });

  it.each(['ordinary', 'latest', 'preheat'] as const)(
    'uses %s for both preview and creation', async (departureMode) => {
      const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
      const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
      const context = buildContext({ previewDeferredObjectivePlan, createDeferredObjective });
      const body = { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00', departureMode };
      const preview = await previewCreateSmartTask({ ...context, body });
      if (!preview.ok) throw new Error('expected ok preview');
      const created = await createCreateSmartTask({ ...context, body: { ...body, deadlineAtMs: preview.deadlineAtMs } });
      expect(created).toEqual({ ok: true });
      const candidate = expect.objectContaining({ departureMode, deadlineAtMs: preview.deadlineAtMs });
      expect(previewDeferredObjectivePlan).toHaveBeenCalledWith('ev-1', candidate);
      expect(createDeferredObjective).toHaveBeenCalledWith('ev-1', candidate);
    },
  );

  it.each([
    { tail: { kind: 'scheduled' as const, startsAtMs: NOW_MS + 90 * 60_000, targetBeforePercent: 78 },
      line: 'Final low-current window reserved 06:30–07:00.', tone: 'info' },
    { tail: { kind: 'fallback' as const },
      line: 'No final low-current window fits. PELS uses its usual price-based schedule.', tone: 'warn' },
    { tail: { kind: 'lost' as const, startsAtMs: NOW_MS + 90 * 60_000, targetBeforePercent: 78 },
      line: 'The final low-current window no longer fits. PELS uses its usual price-based schedule.', tone: 'warn' },
    { tail: undefined, line: 'Final low-current window is not yet reserved.', tone: 'info' },
  ])('reports the final charge decision with Homey-local times ($tone)', async ({ tail, line, tone }) => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate({ departureTail: tail }));
    const preview = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00', departureMode: 'preheat' },
    });
    expect(preview).toMatchObject({ ok: true, departureNotice: { line, tone } });
  });

  it.each([
    { kind: 'temperature', departureMode: 'latest' },
    { kind: 'energy', departureMode: 'preheat' },
    { kind: 'ev_soc', departureMode: 'unknown' },
  ])('rejects unsupported departure preferences ($kind, $departureMode)', async (options) => {
    const previewDeferredObjectivePlan = vi.fn();
    const createDeferredObjective = vi.fn();
    const context = buildContext({ previewDeferredObjectivePlan, createDeferredObjective });
    const body = { deviceId: 'ev-1', target: 80, readyByLocalTime: '07:00', ...options };
    expect(await previewCreateSmartTask({ ...context, body })).toEqual({ ok: false, reason: 'invalid_request' });
    expect(await createCreateSmartTask({ ...context, body })).toEqual({ ok: false, reason: 'invalid_request' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('forwards opted-in extra permissions on the candidate (both toggles)', async () => {
    let received: DeferredObjectivePlanPreviewCandidate | null = null;
    const previewDeferredObjectivePlan = vi.fn((_id: string, candidate: DeferredObjectivePlanPreviewCandidate) => {
      received = candidate;
      return buildEstimate();
    });
    const result = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: {
        deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00',
        exemptFromBudget: true, limitLowerPriorityDevices: true,
      },
    });
    if (!result.ok) throw new Error('expected ok preview');
    expect(received!.rescue).toEqual({ exemptFromBudget: 'always', limitLowerPriorityDevices: 'always' });
  });

  it('omits rescue entirely when no extra permissions are opted in', async () => {
    let received: DeferredObjectivePlanPreviewCandidate | null = null;
    const previewDeferredObjectivePlan = vi.fn((_id: string, candidate: DeferredObjectivePlanPreviewCandidate) => {
      received = candidate;
      return buildEstimate();
    });
    await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    expect(received!.rescue).toBeUndefined();
  });

  it('REJECTS a non-boolean permission flag instead of guessing what it meant', async () => {
    // This used to assert junk read as "off", which was safe while only a literal
    // `true` opted in. It is not safe now that ABSENT and `false` mean opposite
    // things: folding junk into "absent" would silently PRESERVE a standing
    // grant. The boundary rejects it outright — same as a bad `kind`/`target` —
    // so a malformed flag can never resolve to a permission decision at all.
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const result = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: {
        deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00',
        exemptFromBudget: 'yes', limitLowerPriorityDevices: 1,
      },
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_request' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
  });

  it('rolls a ready-by that already passed today to tomorrow', async () => {
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const result = await previewCreateSmartTask({
      ...buildContext({ previewDeferredObjectivePlan }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '03:00' },
    });
    if (!result.ok) throw new Error('expected ok preview');
    // 03:00 local is before now (05:00 local) → next occurrence is tomorrow.
    expect(result.deadlineAtMs).toBe(expectedDeadline('03:00'));
    expect(result.deadlineAtMs).toBeGreaterThan(NOW_MS);
  });
});

describe('createCreateSmartTask', () => {
  it('rejects a malformed candidate without calling the app', async () => {
    const createDeferredObjective = vi.fn();
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: '', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_request' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range target without calling createDeferredObjective', async () => {
    const createDeferredObjective = vi.fn();
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: 'heater-1', kind: 'temperature', target: 5000, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'invalid_candidate' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('re-checks a stale create request and refuses when ownership became provisional', async () => {
    const resolveSmartTaskHomeScope = vi.fn(() => 'unavailable');
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const result = await createCreateSmartTask({
      ...buildContext({ resolveSmartTaskHomeScope, createDeferredObjective }),
      body: { deviceId: 'heater-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(resolveSmartTaskHomeScope).toHaveBeenCalledWith('heater-1');
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('re-checks a stale create request and preserves the hard sub-home reason', async () => {
    const resolveSmartTaskHomeScope = vi.fn(() => 'sub_home');
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const result = await createCreateSmartTask({
      ...buildContext({ resolveSmartTaskHomeScope, createDeferredObjective }),
      body: { deviceId: 'heater-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'device_in_sub_home' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('re-checks a stale create request and rejects an active meter source as not planned', async () => {
    const resolveSmartTaskHomeScope = vi.fn(() => 'source_device');
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const result = await createCreateSmartTask({
      ...buildContext({ resolveSmartTaskHomeScope, createDeferredObjective }),
      body: { deviceId: 'meter-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'device_not_planned' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('forwards a valid candidate to createDeferredObjective', async () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: 'heater-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: true });
    expect(createDeferredObjective).toHaveBeenCalledWith('heater-1', {
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 65,
      deadlineAtMs: expectedDeadline('07:00'),
    });
  });

  it('maps an app rejection reason to the response', async () => {
    const createDeferredObjective = vi.fn(() => ({ ok: false as const, reason: 'device_not_eligible' }));
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: 'ev-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'device_not_eligible' });
  });

  it('maps the picker-only device_not_planned rejection to the response', async () => {
    const createDeferredObjective = vi.fn(() => ({ ok: false as const, reason: 'device_not_planned' }));
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'device_not_planned' });
  });

  it('keeps a not-yet-started write retryable instead of blaming the candidate', async () => {
    const createDeferredObjective = vi.fn(() => ({ ok: false as const, reason: 'unavailable' }));
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: 'ev-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('maps a refused write to the retryable write_conflict reason (no false success)', async () => {
    // The app primitive refused to persist on a transient untrustworthy read.
    // The widget must surface the retryable
    // write_conflict reason rather than reporting `ok: true` while nothing wrote.
    const createDeferredObjective = vi.fn(() => ({ ok: false as const, reason: 'write_refused' }));
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: 'ev-1', kind: 'temperature', target: 65, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: false, reason: 'write_conflict' });
  });

  it('persists the previewed deadline verbatim when the client echoes it back', async () => {
    let received: DeferredObjectivePlanPreviewCandidate | null = null;
    const createDeferredObjective = vi.fn((_deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate) => {
      received = candidate;
      return { ok: true as const };
    });
    const previewedDeadline = expectedDeadline('07:00');
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: {
        deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00', deadlineAtMs: previewedDeadline,
      },
    });
    expect(result).toEqual({ ok: true });
    expect(received).not.toBeNull();
    // The persisted deadline is exactly what the preview resolved — not a fresh
    // server re-resolution that could have rolled to a later occurrence.
    expect(received!.deadlineAtMs).toBe(previewedDeadline);
  });

  // The minute-boundary roll: the user previews "Ready by today 07:00" within
  // the same minute, then confirms a beat later once 07:00 is in the past. The
  // server must NOT silently re-resolve to tomorrow (which would make the
  // created task disagree with the previewed "today" window) — it rejects with
  // `deadline_passed` so the widget re-previews.
  it('rejects a previewed deadline that has slipped into the past with deadline_passed', async () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: {
        deviceId: 'ev-1',
        kind: 'ev_soc',
        target: 80,
        readyByLocalTime: '07:00',
        // One second before "now" — the previewed minute just elapsed.
        deadlineAtMs: NOW_MS - 1000,
      },
    });
    expect(result).toEqual({ ok: false, reason: 'deadline_passed' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('rejects an implausibly far-future client deadline with deadline_passed', async () => {
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: {
        deviceId: 'ev-1',
        kind: 'ev_soc',
        target: 80,
        readyByLocalTime: '07:00',
        deadlineAtMs: NOW_MS + 48 * 60 * 60 * 1000,
      },
    });
    expect(result).toEqual({ ok: false, reason: 'deadline_passed' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });

  it('falls back to server re-resolution when no client deadline is supplied', async () => {
    let received: DeferredObjectivePlanPreviewCandidate | null = null;
    const createDeferredObjective = vi.fn((_deviceId: string, candidate: DeferredObjectivePlanPreviewCandidate) => {
      received = candidate;
      return { ok: true as const };
    });
    const result = await createCreateSmartTask({
      ...buildContext({ createDeferredObjective }),
      body: { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' },
    });
    expect(result).toEqual({ ok: true });
    expect(received!.deadlineAtMs).toBe(expectedDeadline('07:00'));
  });
});

describe('getCreateSmartTaskQuickTargets', () => {
  it('formats each target in the Homey timezone for the widget to send back on create', async () => {
    // 07:30 and 06:40 Oslo.
    const deadlineAtMs = Date.UTC(2026, 0, 1, 6, 30);
    const previewSmartTaskQuickTargets = vi.fn(() => ({
      state: 'ready',
      targets: [{ target: 80, deadlineAtMs, estimate: buildEstimate({ projectedFinishAtMs: Date.UTC(2026, 0, 1, 5, 40) }) }],
    }));
    const response = await getCreateSmartTaskQuickTargets({
      ...buildContext({ previewSmartTaskQuickTargets }), body: { deviceId: 'ev-1', kind: 'ev_soc' },
    });
    expect(previewSmartTaskQuickTargets).toHaveBeenCalledWith('ev-1', 'ev_soc');
    expect(response).toMatchObject({
      state: 'ready',
      targets: [{ target: 80, deadlineAtMs, readyByLocalTime: '07:30', likelyFinishLocalTime: '06:40' }],
    });
  });

  it('passes through why no target can be timed', async () => {
    const previewSmartTaskQuickTargets = vi.fn(() => ({ state: 'unavailable', reason: 'invalid_session' }));
    expect(await getCreateSmartTaskQuickTargets({
      ...buildContext({ previewSmartTaskQuickTargets }), body: { deviceId: 'ev-1', kind: 'ev_soc' },
    })).toEqual({ state: 'unavailable', reason: 'invalid_session' });
  });

  it('rejects a body without a device or a goal kind, and a sub-home device', async () => {
    const previewSmartTaskQuickTargets = vi.fn();
    expect(await getCreateSmartTaskQuickTargets({ ...buildContext({ previewSmartTaskQuickTargets }), body: {} }))
      .toEqual({ state: 'rejected', reason: 'invalid_request' });
    expect(await getCreateSmartTaskQuickTargets({
      ...buildContext({ previewSmartTaskQuickTargets }), body: { deviceId: 'ev-1' },
    })).toEqual({ state: 'rejected', reason: 'invalid_request' });
    expect(await getCreateSmartTaskQuickTargets({
      ...buildContext({ previewSmartTaskQuickTargets, resolveSmartTaskHomeScope: vi.fn(() => 'sub_home') }),
      body: { deviceId: 'ev-1', kind: 'ev_soc' },
    })).toEqual({ state: 'rejected', reason: 'device_in_sub_home' });
    expect(previewSmartTaskQuickTargets).not.toHaveBeenCalled();
  });
});


describe('widget standing permissions', () => {
  it('preserves unmentioned grants and upgrades an explicit grant for preview and create', async () => {
    const previewDeferredObjectivePlan = vi.fn((_id: string, _candidate: DeferredObjectivePlanPreviewCandidate) => buildEstimate());
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const context = buildContext({
      previewDeferredObjectivePlan,
      createDeferredObjective,
      getCreateSmartTaskCandidateDevices: vi.fn(() => ({ state: 'ready', devices: [{
        ...evDevice,
        rescue: { exemptFromBudget: 'at_risk', limitLowerPriorityDevices: 'always' },
      }] })),
    });
    const body = {
      deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00',
      exemptFromBudget: true, pauseLowerPriorityDevices: true,
    };
    expect(await previewCreateSmartTask({ ...context, body })).toMatchObject({ ok: true });
    expect(await createCreateSmartTask({ ...context, body })).toEqual({ ok: true });
    const candidate = previewDeferredObjectivePlan.mock.calls[0]?.[1];
    expect(candidate).toMatchObject({ rescue: {
      exemptFromBudget: 'always', limitLowerPriorityDevices: 'always', pauseLowerPriorityDevices: 'always',
    } });
    expect(createDeferredObjective).toHaveBeenCalledWith('ev-1', candidate);
  });

  it('refuses preview and create when standing permissions cannot be read', async () => {
    const previewDeferredObjectivePlan = vi.fn((_id: string, _candidate: DeferredObjectivePlanPreviewCandidate) => buildEstimate());
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const context = buildContext({
      previewDeferredObjectivePlan, createDeferredObjective,
      getCreateSmartTaskCandidateDevices: vi.fn(() => ({ state: 'unavailable' })),
    });
    const body = { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' };
    expect(await previewCreateSmartTask({ ...context, body })).toEqual({ ok: false, reason: 'unavailable' });
    expect(await createCreateSmartTask({ ...context, body })).toEqual({ ok: false, reason: 'unavailable' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });
});

describe('widget local deadlines', () => {
  const body = { deviceId: 'ev-1', kind: 'ev_soc', target: 80, readyByLocalTime: '07:00' };

  it.each([
    undefined, { getTimezone: () => '' }, { getTimezone: () => 'Invalid/Zone' },
    { getTimezone: () => { throw new Error('Clock not ready'); } },
  ])('refuses local conversions with an unavailable zone %o but accepts the previewed instant', async (clock) => {
    const createDeferredObjective = vi.fn(() => ({ ok: true }));
    const previewDeferredObjectivePlan = vi.fn(() => buildEstimate());
    const { app } = buildContext({ createDeferredObjective, previewDeferredObjectivePlan, previewSmartTaskQuickTargets: vi.fn() }).homey;
    const homey = { app, clock };
    const refusal = { ok: false, reason: 'unavailable' };
    expect(await createCreateSmartTask({ homey, body })).toEqual(refusal);
    expect(await previewCreateSmartTask({ homey, body })).toEqual(refusal);
    expect(await getCreateSmartTaskQuickTargets({ homey, body })).toEqual({ state: 'rejected', reason: 'unavailable' });
    expect(previewDeferredObjectivePlan).not.toHaveBeenCalled();
    expect(createDeferredObjective).not.toHaveBeenCalled();
    const deadlineAtMs = NOW_MS + 3600000;
    expect(await createCreateSmartTask({ homey, body: { ...body, deadlineAtMs } })).toEqual({ ok: true });
    expect(createDeferredObjective).toHaveBeenCalledWith(body.deviceId, expect.objectContaining({ deadlineAtMs }));
  });

  it.each([['Europe/Oslo', 5], ['UTC', 7]] as const)(
    'uses the configured zone %s across the spring clock change', async (zone, hour) => {
      vi.setSystemTime(Date.UTC(2026, 2, 29, 0));
      const { app } = buildContext({ previewDeferredObjectivePlan: vi.fn(() => buildEstimate()) }).homey;
      const homey = { app, clock: { getTimezone: () => zone } };
      expect(await previewCreateSmartTask({ homey, body })).toMatchObject({
        ok: true, deadlineAtMs: Date.UTC(2026, 2, 29, hour),
      });
    },
  );
});
