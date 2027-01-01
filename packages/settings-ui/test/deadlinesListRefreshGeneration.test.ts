import { smartTaskReportFixture } from './helpers/smartTaskReportFixture.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SettingsUiDeferredObjectivePlanHistoryPayload,
} from '../../contracts/src/deferredObjectivePlanHistory.ts';
import { resolvedPlanHistoryEntry } from '../../../test/utils/planHistoryFixtures.ts';

// Stale-history-refresh race guard. PR1 made the independently-fetched history
// callback re-render the active list (to thread the resolved `historyPresent`
// flag). If the user re-opens the Smart tasks tab — firing a second
// `refreshDeadlinesList()` — before the first history request settles, the
// older callback could fire late and re-render the active surface with its own
// (now stale) empty-state, clobbering the newer paint. The controller stamps
// each invocation with a monotonic generation and the history callback only
// re-renders the active list while its generation is still the latest.

const callApiMock = vi.fn();
const logSettingsErrorMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../src/ui/homey.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts');
  return {
    ...actual,
    callApi: (...args: unknown[]) => callApiMock(...args),
    getHomeyClient: () => null,
  };
});

vi.mock('../src/ui/logging.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/logging.ts')>('../src/ui/logging.ts');
  return {
    ...actual,
    logSettingsError: (...args: unknown[]) => logSettingsErrorMock(...args),
  };
});

import { refreshDeadlinesList } from '../src/ui/deadlinesList.ts';
import { SMART_TASK_LIVE_REPORT_UPDATED } from '../src/ui/deferredObjectiveActivePlans.ts';

const HOUR_MS = 3_600_000;
const T0 = Date.UTC(2026, 4, 11, 0, 0, 0);

// Bootstrap payload with no active plans → the active list renders its
// zero-card empty state, which is exactly where `historyPresent` is
// observable in the DOM (first-run copy vs between-runs copy).
const emptyBootstrap = {
  settings: {},
  deferredObjectives: { objectivesByDeviceId: {} },
  deferredObjectiveActivePlans: smartTaskReportFixture(),
};
const emptyDevices = { devices: [] };

const historyEntry = () => resolvedPlanHistoryEntry({
  id: 'entry-1',
  deviceId: 'dev_a',
  deviceName: 'Boiler',
  objectiveKind: 'temperature' as const,
  targetValue: 65,
  deadlineAtMs: T0 + HOUR_MS,
  startedAtMs: T0,
  finalizedAtMs: T0 + HOUR_MS,
  startProgressValue: 50,
  finalProgressValue: 65,
  outcome: 'met' as const,
  metAtMs: T0 + HOUR_MS,
  usedDeadlineReserve: false,
  observedIntervals: [],
  discoveredFrom: 'observation' as const,
  originalPlan: null,
  finalPlan: null,
});

const historyWithEntries = (): SettingsUiDeferredObjectivePlanHistoryPayload => ({
  version: 1,
  entriesByDeviceId: { dev_a: [historyEntry()] },
});
const historyEmpty = (): SettingsUiDeferredObjectivePlanHistoryPayload => ({
  version: 1,
  entriesByDeviceId: {},
});

type Deferred = {
  promise: Promise<SettingsUiDeferredObjectivePlanHistoryPayload>;
  resolve: (value: SettingsUiDeferredObjectivePlanHistoryPayload) => void;
};
const makeDeferred = (): Deferred => {
  let resolve!: (value: SettingsUiDeferredObjectivePlanHistoryPayload) => void;
  const promise = new Promise<SettingsUiDeferredObjectivePlanHistoryPayload>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const installSurfaces = (): void => {
  document.body.replaceChildren();
  const active = document.createElement('div');
  active.id = 'deadlines-list-root';
  document.body.appendChild(active);
  const history = document.createElement('div');
  history.id = 'deadlines-history-root';
  document.body.appendChild(history);
};

const activeSurface = (): HTMLElement => document.getElementById('deadlines-list-root') as HTMLElement;

// Drive a single `refreshDeadlinesList()` invocation, routing bootstrap/devices
// to immediate resolves and the history fetch to the supplied deferred so the
// test controls exactly when each invocation's history callback fires.
const startRefresh = (historyDeferred: Deferred): Promise<void> => {
  callApiMock.mockImplementation((_method: string, path: string) => {
    if (path === '/ui_bootstrap') return Promise.resolve(emptyBootstrap);
    if (path === '/ui_devices') return Promise.resolve(emptyDevices);
    if (path === '/ui_deferred_objective_history') return historyDeferred.promise;
    return Promise.reject(new Error(`unexpected path ${path}`));
  });
  return refreshDeadlinesList();
};

// Drain the microtask queue so the fire-and-forget history `.then` chain
// (`void readDeferredObjectiveHistory(...).then(...)`, which `refreshDeadlinesList`
// does not await) settles. A `setTimeout(0)` macrotask resolves only after the
// pending microtasks have run, so a single turn is enough — no busy loop.
const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('refreshDeadlinesList stale-history-refresh guard', () => {
  beforeEach(() => {
    callApiMock.mockReset();
    logSettingsErrorMock.mockReset().mockResolvedValue(undefined);
    installSurfaces();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('ignores a stale (older-generation) history callback while honouring the current one', async () => {
    // Invocation 1: history HAS entries (would render the between-runs copy if
    // its callback ever re-rendered the active list). Hold its history fetch
    // open so the callback can fire late.
    const first = makeDeferred();
    const firstRefresh = startRefresh(first);
    await flush();
    // Bootstrap-side paint: empty active list, history not yet known → the
    // conservative first-run copy.
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();
    expect(activeSurface().textContent).not.toContain('No smart tasks scheduled');

    // Invocation 2 (user re-opens the tab): bumps the generation. History has
    // NO entries → its current-generation callback re-renders the first-run
    // copy. Resolve its history immediately.
    const second = makeDeferred();
    const secondRefresh = startRefresh(second);
    second.resolve(historyEmpty());
    await secondRefresh;
    await flush();
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();
    expect(activeSurface().textContent).not.toContain('No smart tasks scheduled');

    // Now the STALE invocation-1 history settles with entries. Its callback is
    // older-generation, so it must NOT flip the active surface to between-runs.
    first.resolve(historyWithEntries());
    await firstRefresh;
    await flush();
    expect(activeSurface().querySelector('[data-state="empty-between-runs"]')).toBeNull();
    expect(activeSurface().textContent).not.toContain('No smart tasks scheduled');
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();
  });

  it('lets the latest invocation history callback re-render the active list (between-runs)', async () => {
    // Single, current invocation whose history HAS entries → the callback is
    // the latest generation and must flip the active empty state from the
    // first-run fallback to the between-runs copy. Positive control proving the
    // guard does not over-suppress the legitimate re-render.
    const only = makeDeferred();
    const refresh = startRefresh(only);
    await flush();
    // Before history resolves: first-run fallback.
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();

    only.resolve(historyWithEntries());
    await refresh;
    await flush();
    // History present + current generation → between-runs copy now owns the
    // empty state.
    expect(activeSurface().querySelector('[data-state="empty-between-runs"]')).not.toBeNull();
    expect(activeSurface().textContent).toContain('No smart tasks scheduled');
    expect(activeSurface().querySelector('[data-state="empty"]')).toBeNull();
  });
});

describe('refreshDeadlinesList schedules that cannot run', () => {
  const taskEntry = { schedule: { action: { type: 'task' } }, state: 'invalid' };
  const refreshWith = async (schedules: unknown): Promise<void> => {
    callApiMock.mockImplementation((_method: string, path: string) => {
      if (path === '/ui_bootstrap') return Promise.resolve(emptyBootstrap);
      if (path === '/ui_devices') return Promise.resolve({ devices: [], schedules });
      if (path === '/ui_deferred_objective_history') return Promise.resolve(historyEmpty());
      return Promise.reject(new Error(`unexpected path ${path}`));
    });
    await refreshDeadlinesList();
    await flush();
  };

  beforeEach(() => {
    callApiMock.mockReset();
    logSettingsErrorMock.mockReset().mockResolvedValue(undefined);
    installSurfaces();
  });

  it('keeps the notice through an unavailable schedules read and clears it on an empty one', async () => {
    await refreshWith({ ok: true, data: { entries: [taskEntry] } });
    expect(activeSurface().querySelector('#deadlines-schedules-notice')).not.toBeNull();

    // A failed read is not a home whose schedules all run.
    await refreshWith({ ok: false, error: 'unavailable' });
    expect(activeSurface().querySelector('#deadlines-schedules-notice')).not.toBeNull();

    await refreshWith({ ok: true, data: { entries: [] } });
    expect(activeSurface().querySelector('#deadlines-schedules-notice')).toBeNull();
  });
});

it('retries a visible failed list and repaints later reports without fetching', async () => {
  vi.useFakeTimers();
  try {
    installSurfaces();
    const panel = document.createElement('section');
    panel.id = 'deadlines-panel';
    document.body.appendChild(panel);
    panel.appendChild(activeSurface());
    const readDevices = vi.fn()
      .mockRejectedValueOnce(new Error('device inventory unavailable'))
      .mockRejectedValueOnce(new Error('still unavailable'))
      .mockResolvedValue(emptyDevices);
    callApiMock.mockImplementation(async (_method: string, path: string) => {
      if (path === '/ui_bootstrap') return emptyBootstrap;
      if (path === '/ui_devices') return readDevices();
      return historyEmpty();
    });

    await refreshDeadlinesList();
    expect(readDevices).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event(SMART_TASK_LIVE_REPORT_UPDATED));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readDevices).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(readDevices).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(readDevices).toHaveBeenCalledTimes(3);
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();

    document.dispatchEvent(new Event(SMART_TASK_LIVE_REPORT_UPDATED));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readDevices).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    document.body.replaceChildren();
  }
});

describe('refreshDeadlinesList over a list already drawn', () => {
  beforeEach(() => {
    callApiMock.mockReset();
    logSettingsErrorMock.mockReset().mockResolvedValue(undefined);
    installSurfaces();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('keeps the list up while it is read again, and when that read gets no answer', async () => {
    const history = makeDeferred();
    history.resolve(historyEmpty());
    await startRefresh(history);
    await flush();
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();

    let refuse: (error: Error) => void = () => {};
    callApiMock.mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    const reopened = refreshDeadlinesList();
    await flush();
    expect(activeSurface().querySelector('[data-state="loading"]')).toBeNull();
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();

    callApiMock.mockRejectedValue(new Error('App is not available'));
    await refreshDeadlinesList();
    refuse(new Error('App is not available'));
    await flush();
    expect(activeSurface().querySelector('[data-state="error"]')).toBeNull();
    expect(activeSurface().querySelector('[data-state="empty"]')).not.toBeNull();
    void reopened;
  });
});
