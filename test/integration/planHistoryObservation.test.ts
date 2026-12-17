import { describe, expect, it, vi } from 'vitest';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import {
  createPlanHistoryObservation, WATERMARK_IDLE_REFRESH_MS, type PlanHistoryWatermarkRead,
} from '../../lib/objectives/deferredObjectives/planHistoryObservation';
import { createPlanHistoryWatermarkStore } from '../../lib/objectives/deferredObjectives/planHistoryWatermarkStore';
import type { DeferredObjectiveRosterRead } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK } from '../../lib/utils/settingsKeys';

const bootAtMs = 1_760_000_000_000;
const priorAtMs = bootAtMs - 60 * 60 * 1000;
const offlineDeadline = bootAtMs - 1000;

const trustedRoster: DeferredObjectiveRosterRead = {
  status: 'resolved',
  settings: {
    objectivesByDeviceId: {
      heater: {
        kind: 'temperature', enabled: true, enforcement: 'soft', deadlineAtMs: offlineDeadline,
        targetTemperatureC: 65,
      },
      'future-heater': {
        kind: 'temperature', enabled: true, enforcement: 'soft', deadlineAtMs: bootAtMs + 1000,
        targetTemperatureC: 61,
      },
    },
  },
};

function createHarness(watermark: PlanHistoryWatermarkRead, roster: DeferredObjectiveRosterRead) {
  let dirty = false;
  const state = { canPersistHistory: true };
  const recorder = {
    observe: vi.fn(),
    backfillFromConfig: vi.fn(() => { dirty = true; }),
    flushIfDirty: vi.fn(() => {
      const persisted = state.canPersistHistory && dirty;
      if (persisted) dirty = false;
      return persisted;
    }),
    isDirty: () => dirty,
  };
  const store = {
    read: vi.fn<() => PlanHistoryWatermarkRead>().mockReturnValue(watermark),
    write: vi.fn<(atMs: number) => boolean>().mockReturnValue(true),
  };
  const readFreshRoster = vi.fn<() => DeferredObjectiveRosterRead>().mockReturnValue(roster);
  return { recorder, store, readFreshRoster, state };
}

describe('plan history observation', () => {
  it('retries the offline scan with its original boot bound and fences the watermark', () => {
    const { recorder, store, readFreshRoster } = createHarness(
      { kind: 'present', atMs: priorAtMs }, { status: 'unavailable' },
    );
    const observation = createPlanHistoryObservation(recorder, store, readFreshRoster, bootAtMs);
    observation.observe([], bootAtMs + 1000, createEmptyActivePlans(), new Map());
    observation.finish(bootAtMs + 1500);
    expect(recorder.observe).toHaveBeenCalledOnce();
    expect(recorder.backfillFromConfig).not.toHaveBeenCalled();
    expect(store.write).not.toHaveBeenCalled();

    readFreshRoster.mockReturnValue(trustedRoster);
    observation.observe([], bootAtMs + 2000, createEmptyActivePlans(), new Map());
    expect(recorder.backfillFromConfig).toHaveBeenCalledOnce();
    expect(recorder.backfillFromConfig).toHaveBeenCalledWith(
      expect.arrayContaining([{ deviceId: 'heater', deadlineAtMs: offlineDeadline, targetValue: 65 }]),
      priorAtMs, bootAtMs,
    );
    expect(store.write.mock.calls).toEqual([[bootAtMs]]);
    observation.finish(bootAtMs + 2000);
    expect(store.write.mock.calls).toEqual([[bootAtMs], [bootAtMs + 2000]]);
  });

  it('forwards the accepted physical intervals alongside each lifecycle observation', () => {
    const { recorder, store, readFreshRoster } = createHarness({ kind: 'absent' }, trustedRoster);
    const observation = createPlanHistoryObservation(recorder, store, readFreshRoster, bootAtMs);
    const atMs = bootAtMs + 30_000;
    const plans = createEmptyActivePlans();
    const intervals = new Map([['heater', { startsAtMs: bootAtMs, endsAtMs: atMs, drawKw: 1, creditable: true }]]);
    observation.observe([], atMs, plans, intervals);
    expect(recorder.observe).toHaveBeenCalledExactlyOnceWith([], atMs, plans, intervals);
  });

  it('retries a history save without re-scanning the roster', () => {
    const { recorder, store, readFreshRoster, state } = createHarness(
      { kind: 'present', atMs: priorAtMs }, trustedRoster,
    );
    state.canPersistHistory = false;
    const observation = createPlanHistoryObservation(recorder, store, readFreshRoster, bootAtMs);
    observation.observe([], bootAtMs + 1000, createEmptyActivePlans(), new Map());
    expect(store.write).not.toHaveBeenCalled();

    state.canPersistHistory = true;
    observation.observe([], bootAtMs + 2000, createEmptyActivePlans(), new Map());
    expect(recorder.backfillFromConfig).toHaveBeenCalledOnce();
    expect(readFreshRoster).toHaveBeenCalledOnce();
    expect(store.write.mock.calls).toEqual([[bootAtMs]]);
  });

  it('holds expiry for an offline deadline until the recovered entry is saved', () => {
    const { recorder, store, readFreshRoster, state } = createHarness(
      { kind: 'present', atMs: priorAtMs }, { status: 'unavailable' },
    );
    const observation = createPlanHistoryObservation(recorder, store, readFreshRoster, bootAtMs);
    expect(observation.canFinalizeDeadline(bootAtMs + 1)).toBe(true);
    expect(observation.canFinalizeDeadline(offlineDeadline)).toBe(false);

    readFreshRoster.mockReturnValue(trustedRoster);
    state.canPersistHistory = false;
    expect(observation.canFinalizeDeadline(offlineDeadline)).toBe(false);
    expect(store.write).not.toHaveBeenCalled();
    state.canPersistHistory = true;
    expect(observation.canFinalizeDeadline(offlineDeadline)).toBe(true);
    expect(recorder.backfillFromConfig).toHaveBeenCalledOnce();
  });

  it.each([{ kind: 'corrupt' }, { kind: 'present', atMs: bootAtMs + 30_000 }] as const)(
    'starts at boot when no valid preceding watermark exists (%j)',
    (watermark) => {
      const { recorder, store, readFreshRoster } = createHarness(watermark, trustedRoster);
      const observation = createPlanHistoryObservation(recorder, store, readFreshRoster, bootAtMs);
      expect(recorder.backfillFromConfig).not.toHaveBeenCalled();
      expect(store.write).toHaveBeenCalledExactlyOnceWith(bootAtMs);
      observation.finish(bootAtMs + 1000);
      expect(store.write).toHaveBeenLastCalledWith(bootAtMs + 1000);
    },
  );

  it('advances the throttle only on an acknowledged watermark write', () => {
    const { recorder, store, readFreshRoster } = createHarness({ kind: 'absent' }, trustedRoster);
    const observation = createPlanHistoryObservation(recorder, store, readFreshRoster, bootAtMs);
    const firstAdvance = bootAtMs + WATERMARK_IDLE_REFRESH_MS;
    store.write.mockReturnValueOnce(false);
    observation.observe([], firstAdvance - 1, createEmptyActivePlans(), new Map());
    observation.observe([], firstAdvance, createEmptyActivePlans(), new Map());
    observation.observe([], firstAdvance + 1000, createEmptyActivePlans(), new Map());
    observation.observe([], firstAdvance + 2000, createEmptyActivePlans(), new Map());
    expect(store.write.mock.calls).toEqual([[bootAtMs], [firstAdvance], [firstAdvance + 1000]]);
    expect(readFreshRoster).not.toHaveBeenCalled();
  });

  it('does not seed a watermark while the existing value is unavailable', () => {
    const { recorder, store, readFreshRoster } = createHarness({ kind: 'unavailable' }, trustedRoster);
    const observation = createPlanHistoryObservation(recorder, store, readFreshRoster, bootAtMs);
    observation.finish(bootAtMs + 1000);
    expect(readFreshRoster).not.toHaveBeenCalled();
    expect(store.write).not.toHaveBeenCalled();
    store.read.mockReturnValue({ kind: 'absent' });
    observation.observe([], bootAtMs + 1000, createEmptyActivePlans(), new Map());
    expect(store.write.mock.calls).toEqual([[bootAtMs]]);
  });
});

describe('history watermark settings adapter', () => {
  it('requires a resolved key list before treating an empty read as absent', () => {
    const settings = { get: vi.fn().mockReturnValue(undefined), getKeys: vi.fn(), set: vi.fn() };
    const store = createPlanHistoryWatermarkStore(settings, { error: vi.fn() });
    settings.getKeys.mockReturnValue([DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK]);
    expect(store.read()).toEqual({ kind: 'unavailable' });
    settings.getKeys.mockReturnValue([]);
    expect(store.read()).toEqual({ kind: 'absent' });
    settings.get.mockReturnValue('broken');
    expect(store.read()).toEqual({ kind: 'corrupt' });
  });
});
