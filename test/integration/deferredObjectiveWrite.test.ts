import { bindLegacyUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { captureDebugTopic } from '../utils/loggerCapture';
import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { createCurrentTaskEvaluationReader } from '../../lib/objectives/deferredObjectives/currentTaskEvaluation';
import { resolveObjectiveTargetValue } from '../../packages/shared-domain/src/deferredObjectiveValues';
import { describe, expect, it, vi } from 'vitest';
import {
  clearUserObjectiveForDevice,
  writeObjective,
  expireUserObjective,
  type DeferredObjectiveDeviceWriteDeps,
} from '../../lib/objectives/deferredObjectives/objectiveWrite';
import {
  readObjectiveForDevice, readObjectiveForDeviceState,
  readSmartTaskInProgress,
  readSmartTaskOpen,
  type ObjectiveSettingsStore,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';
import type { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import type { DeferredObjectivePlanHistoryRecorder } from '../../lib/objectives/deferredObjectives/planHistory';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';

const NOW_MS = Date.UTC(2026, 0, 1, 12, 0, 0);
const DEADLINE_MS = NOW_MS + 6 * 60 * 60 * 1000;

const evEntry: DeferredObjectiveSettingsEntry = {
  enabled: true,
  kind: 'ev_soc',
  enforcement: 'soft',
  targetPercent: 80,
  deadlineAtMs: DEADLINE_MS,
};

const temperatureEntry = {
  enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 22, deadlineAtMs: DEADLINE_MS,
} as const;
const preparation = {
  scheduleId: 'office', occurrenceKey: '2026-01-01|19:00', atMs: DEADLINE_MS, mode: 'Office',
};

const keyFor = (deviceId: string): string => `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${deviceId}`;

// In-memory store standing in for `homey.settings` (structurally an
// ObjectiveSettingsStore). Per-key set/unset keep the live key list consistent.
const buildStore = (
  seed: Record<string, DeferredObjectiveSettingsEntry> = {},
): ObjectiveSettingsStore & { raw: Map<string, unknown> } => {
  const raw = new Map<string, unknown>();
  for (const [deviceId, entry] of Object.entries(seed)) raw.set(keyFor(deviceId), entry);
  return {
    raw,
    get: (key) => raw.get(key),
    set: (key, value) => { raw.set(key, value); },
    unset: (key) => { raw.delete(key); },
    getKeys: () => [...raw.keys()],
  };
};

// ─── Device-scoped operations (per-device-key) ───────────────────────────────

describe('device-scoped objective ops (per-device-key)', () => {
  const buildDeviceDeps = (
    store: ObjectiveSettingsStore,
  ) => {
    const activePlanRecorder = {
      markPending: vi.fn(),
      clearForDevice: vi.fn(),
      flushIfDirty: vi.fn(),
    } as unknown as DeferredObjectiveActivePlanRecorder;
    const planHistoryRecorder = {
      finalizeForUserChange: vi.fn(),
      finalizeElapsedDeadline: vi.fn(),
      canFinalizeDeadline: vi.fn(() => true),
      flushIfDirty: vi.fn(),
    } as unknown as DeferredObjectivePlanHistoryRecorder;
    const deps: DeferredObjectiveDeviceWriteDeps = {
      store: bindLegacyUserObjectiveRepository(store),
      activePlanRecorder,
      planHistoryRecorder,
      nowMs: NOW_MS,
      hoursRemaining: { forgetDevice: vi.fn() },
      resolveDeviceHomeScope: () => 'main',
      validateUserGoal: (_deviceId, entry) => ({ accepted: true, entry }),
      readCurrentTaskEvaluation: (deviceId, objective) => inactiveTaskEvaluation(
        deviceId, objective.deadlineAtMs, resolveObjectiveTargetValue(objective),
      ),
    };
    return { deps, activePlanRecorder, planHistoryRecorder };
  };

  it('disarms the matching goal once and leaves replacement and preparation entries alone', () => {
    const store = buildStore();
    const { deps, activePlanRecorder, planHistoryRecorder } = buildDeviceDeps(store);
    const current = {
      ...evEntry,
      rescue: { exemptFromBudget: 'always' as const },
      goalIdentity: { version: 1 as const, id: 'existing', revision: 1, startsAtMs: NOW_MS },
    };
    store.set(keyFor('ev-1'), current);
    const expiry = { ...deps, nowMs: DEADLINE_MS };
    expect(expireUserObjective(expiry, 'ev-1', current)).toBe(true);
    expect(readObjectiveForDeviceState(store, 'ev-1')).toMatchObject({
      state: 'present', entry: {
        ...current, enabled: false, goalIdentity: { ...current.goalIdentity, revision: 2 },
      },
    });
    expect(expireUserObjective(expiry, 'ev-1', current)).toBe(false);
    expect(deps.hoursRemaining.forgetDevice).toHaveBeenCalledExactlyOnceWith('ev-1', 'existing');
    expect(activePlanRecorder.clearForDevice).toHaveBeenCalledExactlyOnceWith('ev-1');
    expect(planHistoryRecorder.finalizeElapsedDeadline).toHaveBeenCalledExactlyOnceWith('ev-1', DEADLINE_MS, current);

    const replacement = { ...current, targetPercent: 90, goalIdentity: { ...current.goalIdentity, id: 'new' } };
    store.set(keyFor('ev-1'), replacement);
    expect(expireUserObjective(expiry, 'ev-1', current)).toBe(false);
    expect(store.get(keyFor('ev-1'))).toEqual(replacement);

    const preparation = {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 22,
      deadlineAtMs: DEADLINE_MS,
      preparation: {
        scheduleId: 'schedule', occurrenceKey: '2026-01-01|18:00', atMs: DEADLINE_MS, mode: 'Home',
      },
    };
    store.set(keyFor('ev-1'), preparation);
    expect(expireUserObjective(expiry, 'ev-1', current)).toBe(false);
    expect(store.get(keyFor('ev-1'))).toEqual(preparation);
  });


  it('upsert writes the device key and runs notify→flush for a fresh create', () => {
    const store = buildStore();
    const h = buildDeviceDeps(store);
    writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(readObjectiveForDevice(store, 'ev-1')).toMatchObject({ ...evEntry, goalIdentity: { revision: 1 } });
    expect(h.activePlanRecorder.markPending).toHaveBeenCalledOnce();
    expect(h.planHistoryRecorder.finalizeForUserChange).not.toHaveBeenCalled();
    expect(h.activePlanRecorder.flushIfDirty).toHaveBeenCalledOnce();
    expect(h.planHistoryRecorder.flushIfDirty).toHaveBeenCalledOnce();
  });

  it('persists goal identity across edits and assigns a new ID after clear', () => {
    const store = buildStore();
    const { deps } = buildDeviceDeps(store);
    const readIdentity = (deviceId: string) => {
      const current = readObjectiveForDeviceState(store, deviceId);
      return current.state === 'present' ? current.entry.goalIdentity : undefined;
    };
    writeObjective(deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    const initial = readIdentity('ev-1');
    expect(initial).toMatchObject({ version: 1, revision: 1, startsAtMs: NOW_MS });
    expect(initial?.id).toBeTruthy();

    const edited = { ...evEntry, targetPercent: 90 };
    const later = { ...deps, nowMs: NOW_MS + 60_000 };
    writeObjective(later, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: edited });
    expect(readIdentity('ev-1')).toEqual({ ...initial, revision: 2, runRevision: 2 });
    writeObjective(later, { intent: 'deadline', deviceId: 'ev-2', deviceName: 'Garage', entry: edited });
    expect(readIdentity('ev-2')?.id).not.toBe(initial?.id);

    clearUserObjectiveForDevice(later, { deviceId: 'ev-1', deviceName: 'Driveway' });
    writeObjective(later, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: edited });
    expect(readIdentity('ev-1')).toMatchObject({ revision: 1, startsAtMs: later.nowMs });
    expect(readIdentity('ev-1')?.id).not.toBe(initial?.id);
  });

  it.each(['fresh', 'deadline'] as const)(
    'lets a user task take over a preparation run with the same target and deadline',
    (intent) => {
      const store = buildStore({ heater: { ...temperatureEntry, preparation } });
      const h = buildDeviceDeps(store);

      expect(readSmartTaskOpen(store, 'heater', NOW_MS)).toBe('none');
      expect(readSmartTaskInProgress(store, 'heater', NOW_MS)).toBe('none');
      expect(writeObjective(h.deps, { intent, deviceId: 'heater', deviceName: 'Heater', entry: temperatureEntry })).toEqual({ persisted: true });
      expect(readObjectiveForDevice(store, 'heater')).toMatchObject(temperatureEntry);
      expect(h.planHistoryRecorder.finalizeForUserChange)
        .toHaveBeenCalledWith('heater', NOW_MS, 'replaced', expect.anything(), { ...temperatureEntry, preparation });
      expect(h.activePlanRecorder.markPending)
        .toHaveBeenCalledWith(expect.not.objectContaining({ preparation: expect.anything() }), NOW_MS);
    },
  );

  it('PER-KEY ISOLATION: writing device A never touches device B\'s key (clobber-immunity proof)', () => {
    const store = buildStore({ 'ev-1': evEntry });
    const h = buildDeviceDeps(store);
    writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-2', deviceName: 'Garage', entry: evEntry });
    // Both keys present; ev-1's entry is byte-for-byte untouched.
    expect(readObjectiveForDevice(store, 'ev-1')).toEqual(evEntry);
    expect(readObjectiveForDevice(store, 'ev-2')).toMatchObject(evEntry);
    expect(store.getKeys().filter((k) => k.startsWith(PER_DEVICE_OBJECTIVE_KEY_PREFIX)).sort())
      .toEqual([keyFor('ev-1'), keyFor('ev-2')]);
  });

  it('clear unsets ONLY the target device\'s key, leaving siblings intact', () => {
    const store = buildStore({ 'ev-1': evEntry, 'ev-2': { ...evEntry, targetPercent: 50 } });
    const h = buildDeviceDeps(store);
    clearUserObjectiveForDevice(h.deps, { deviceId: 'ev-1', deviceName: 'Driveway' });
    expect(readObjectiveForDevice(store, 'ev-1')).toBeUndefined();
    // Sibling key survives the clear.
    expect(readObjectiveForDevice(store, 'ev-2')).toEqual({ ...evEntry, targetPercent: 50 });
    expect(h.planHistoryRecorder.finalizeForUserChange).toHaveBeenCalledWith('ev-1', NOW_MS, 'abandoned', expect.objectContaining({ completion: { kind: 'inactive' } }), evEntry);
    expect(h.activePlanRecorder.clearForDevice).toHaveBeenCalledWith('ev-1');
    expect(h.activePlanRecorder.flushIfDirty).toHaveBeenCalledOnce();
  });

  it('clear is a no-op (no notify) when the device has no key at all', () => {
    const store = buildStore();
    const h = buildDeviceDeps(store);
    clearUserObjectiveForDevice(h.deps, { deviceId: 'ev-1', deviceName: 'Driveway' });
    expect(h.activePlanRecorder.clearForDevice).not.toHaveBeenCalled();
    expect(h.activePlanRecorder.flushIfDirty).not.toHaveBeenCalled();
  });

  it('can explicitly clear a listed damaged key during pending legacy import', () => {
    const store = buildStore();
    store.raw.set(keyFor('ev-1'), undefined); // key present in getKeys, value reads undefined
    const h = buildDeviceDeps(store);
    clearUserObjectiveForDevice(h.deps, { deviceId: 'ev-1', deviceName: 'Driveway' });
    expect(store.raw.has(keyFor('ev-1'))).toBe(false);
    expect(h.activePlanRecorder.flushIfDirty).toHaveBeenCalledOnce();
  });

  it('clears a confirmed task even when the key list cannot be read', () => {
    const store = buildStore({ 'ev-1': evEntry });
    const flaky = { ...store, getKeys: (): string[] => { throw new Error('SDK read failed'); } };
    const h = buildDeviceDeps(flaky);
    clearUserObjectiveForDevice(h.deps, { deviceId: 'ev-1', deviceName: 'Driveway' });
    expect(store.raw.has(keyFor('ev-1'))).toBe(false); // genuinely cleared
    expect(h.activePlanRecorder.flushIfDirty).toHaveBeenCalledOnce();
  });

  it('upsert REFUSES (no write) when the key exists but its value reads as undefined — never clobber on a flaky read', () => {
    const store = buildStore();
    store.raw.set(keyFor('ev-1'), undefined); // flaky read of an existing key
    const h = buildDeviceDeps(store);
    const outcome = writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(outcome).toEqual({ persisted: false, reason: 'untrusted_absence' });
    expect(store.raw.get(keyFor('ev-1'))).toBeUndefined(); // NOT overwritten
    expect(h.activePlanRecorder.flushIfDirty).not.toHaveBeenCalled();
  });

  it('captures old-task completion before persisting the new target', () => {
    const store = buildStore({ 'ev-1': evEntry });
    const h = buildDeviceDeps(store);
    const evaluation = { ...inactiveTaskEvaluation('ev-1', DEADLINE_MS, 80),
      progress: { kind: 'known' as const, value: 70, direction: 'increasing' as const },
      completion: { kind: 'unmet' as const },
    };
    const readCurrentTaskEvaluation = vi.fn((deviceId: string, objective: DeferredObjectiveSettingsEntry) => {
      expect(readObjectiveForDevice(store, deviceId)).toEqual(evEntry);
      expect(objective).toEqual(evEntry);
      return evaluation;
    });
    writeObjective(
      { ...h.deps, readCurrentTaskEvaluation },
      { intent: 'submit', deviceId: 'ev-1', deviceName: 'Driveway', entry: { ...evEntry, targetPercent: 90 } },
    );
    expect(readCurrentTaskEvaluation).toHaveBeenCalledOnce();
    expect(h.planHistoryRecorder.finalizeForUserChange).toHaveBeenCalledWith(
      'ev-1', NOW_MS, 'replaced', evaluation, evEntry,
    );
  });

  it('does not refresh retained history using a goal that has no exact observed obligation', () => {
    const store = buildStore({ 'ev-1': evEntry });
    const h = buildDeviceDeps(store);
    const hasObservedTask = vi.fn(() => false);
    const getDevices = vi.fn(() => { throw new Error('must not read facts for a different obligation'); });
    const readCurrentTaskEvaluation = createCurrentTaskEvaluationReader({
      getDevices,
      getThermalDirection: () => 'heating',
      getDeliveredEnergyKWh: () => 0,
      getStallClassification: () => undefined,
      hasObservedTask,
    });
    writeObjective(
      { ...h.deps, readCurrentTaskEvaluation },
      { intent: 'submit', deviceId: 'ev-1', deviceName: 'Driveway', entry: { ...evEntry, targetPercent: 90 } },
    );
    expect(hasObservedTask).toHaveBeenCalledWith('ev-1', evEntry);
    expect(getDevices).not.toHaveBeenCalled();
    expect(h.planHistoryRecorder.finalizeForUserChange).toHaveBeenCalledWith('ev-1', NOW_MS, 'replaced', undefined, evEntry);
  });

  it('does not finalize history when persisting the edit throws', () => {
    const store = buildStore({ 'ev-1': evEntry });
    const h = buildDeviceDeps(store);
    const set = vi.fn(() => { throw new Error('write failed'); });
    expect(() => writeObjective(
      { ...h.deps, store: bindLegacyUserObjectiveRepository({ ...store, set }) },
      { intent: 'submit', deviceId: 'ev-1', deviceName: 'Driveway', entry: { ...evEntry, targetPercent: 90 } },
    )).toThrow('write failed');
    expect(h.planHistoryRecorder.finalizeForUserChange).not.toHaveBeenCalled();
  });

  it('upsert finalizes the prior run as replaced when overwriting an active objective', () => {
    const store = buildStore({ 'ev-1': { ...evEntry, targetPercent: 50 } });
    const h = buildDeviceDeps(store);
    writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(h.planHistoryRecorder.finalizeForUserChange).toHaveBeenCalledWith('ev-1', NOW_MS, 'replaced', expect.objectContaining({ completion: { kind: 'inactive' } }), { ...evEntry, targetPercent: 50 });
    expect(h.activePlanRecorder.markPending).toHaveBeenCalledOnce();
  });

  it('a deadline command preserves a standing rescue permission', () => {
    const store = buildStore({
      'ev-1': { ...evEntry, targetPercent: 50, rescue: { exemptFromBudget: 'always' } },
    });
    const h = buildDeviceDeps(store);
    // Deadline update: a bare goal/deadline entry with no rescue field.
    writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(readObjectiveForDevice(store, 'ev-1')).toEqual({
      ...evEntry,
      rescue: { exemptFromBudget: 'always' },
    });
  });

  it('an authoritative submission writes the entry rescue verbatim (clearing it)', () => {
    const store = buildStore({ 'ev-1': { ...evEntry, rescue: { exemptFromBudget: 'always' } } });
    const h = buildDeviceDeps(store);
    writeObjective(h.deps, { intent: 'submit', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(readObjectiveForDevice(store, 'ev-1')).toMatchObject(evEntry);
    expect(readObjectiveForDevice(store, 'ev-1')!.rescue).toBeUndefined();
  });

  // ── Create: never over an open task ─────────────────────────────────────────

  it('create REFUSES (no write, no notify) a device with an open task', () => {
    const objectiveDebug = captureDebugTopic('deferred_objectives');
    const store = buildStore({ 'ev-1': { ...evEntry, targetPercent: 50 } });
    const h = buildDeviceDeps(store);
    const outcome = writeObjective(h.deps, { intent: 'fresh', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(outcome).toEqual({ persisted: false, reason: 'open_task_exists' });
    expect(readObjectiveForDevice(store, 'ev-1')).toEqual({ ...evEntry, targetPercent: 50 });
    expect(h.activePlanRecorder.markPending).not.toHaveBeenCalled();
    expect(objectiveDebug.events()).toContainEqual(expect.objectContaining({
      event: 'objective_write_refused', reason: 'open_task_exists',
    }));
  });

  it('create REFUSES a paused task whose ready-by is still ahead, which is still open', () => {
    const store = buildStore({ 'ev-1': { ...evEntry, enabled: false } });
    const h = buildDeviceDeps(store);
    expect(writeObjective(h.deps, { intent: 'fresh', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry }))
      .toEqual({ persisted: false, reason: 'open_task_exists' });
  });

  it('create writes over a finished run, and drops that run\'s permissions', () => {
    const store = buildStore({
      'ev-1': { ...evEntry, enabled: false, deadlineAtMs: NOW_MS - 60_000, rescue: { exemptFromBudget: 'always' } },
    });
    const h = buildDeviceDeps(store);
    const outcome = writeObjective(h.deps, { intent: 'fresh', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(outcome).toEqual({ persisted: true });
    expect(readObjectiveForDevice(store, 'ev-1')).toMatchObject(evEntry);
    expect(readObjectiveForDevice(store, 'ev-1')).not.toHaveProperty('rescue');
  });

  // ── Outcome contract: persisted vs refused (the false-success fix) ──────────

  it('upsert returns { persisted: true } on a successful write', () => {
    // An empty store: Homey leaves a never-written key out of `getKeys()`, so
    // the absence is trusted.
    const store = buildStore();
    const h = buildDeviceDeps(store);
    const outcome = writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(outcome).toEqual({ persisted: true });
  });

  it('upsert REFUSES with untrusted_absence when the key list throws', () => {
    // A key list that cannot be read cannot prove the device has no task, so a
    // create must refuse rather than write over one it could not read.
    const store = buildStore({ 'ev-1': evEntry });
    const flaky = { ...store, getKeys: (): string[] => { throw new Error('SDK read failed'); } };
    const h = buildDeviceDeps(flaky);
    const outcome = writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-2', deviceName: 'Garage', entry: evEntry });
    expect(outcome).toEqual({ persisted: false, reason: 'untrusted_absence' });
    expect(store.raw.has(keyFor('ev-2'))).toBe(false);
    expect(h.activePlanRecorder.flushIfDirty).not.toHaveBeenCalled();
  });

  // ── Refusal observability: a topic-gated `deferred_objectives` debug trace ──
  // so a transient refusal is correlatable server-side, not only visible as the
  // user-facing card error.

  it('upsert emits objective_write_refused on an untrusted-absence refusal', () => {
    const objectiveDebug = captureDebugTopic('deferred_objectives');
    const store = buildStore();
    store.raw.set(keyFor('ev-1'), undefined); // flaky read of an existing key
    const h = buildDeviceDeps(store);
    writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(objectiveDebug.events()).toContainEqual(expect.objectContaining({
      event: 'objective_write_refused', deviceId: 'ev-1', reason: 'untrusted_absence',
    }));
  });

  it('does NOT emit objective_write_refused on a successful write', () => {
    const objectiveDebug = captureDebugTopic('deferred_objectives');
    const store = buildStore();
    const h = buildDeviceDeps(store);
    writeObjective(h.deps, { intent: 'deadline', deviceId: 'ev-1', deviceName: 'Driveway', entry: evEntry });
    expect(objectiveDebug.findEvents('objective_write_refused')).toHaveLength(0);
  });
});
