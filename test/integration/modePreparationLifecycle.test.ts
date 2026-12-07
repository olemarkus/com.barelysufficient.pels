import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import {
  MAX_MODE_PREPARATION_LEAD_MS, type ModePreparationChainLink, type ModePreparationChainRead,
  type ModePreparationOccurrenceState,
} from '../../lib/ports/modePreparation';
import type { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import { ModePreparationLifecycle } from '../../lib/objectives/deferredObjectives/modePreparationLifecycle';
import {
  createModePreparationLifecycleStore,
} from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import type { DeferredObjectivePlanHistoryRecorder } from '../../lib/objectives/deferredObjectives/planHistory';
import {
  readObjectiveForDevice, writeObjectiveForDevice,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import {
  clearObjectiveForDevice, upsertObjectiveForDevice, type DeferredObjectiveDeviceWriteDeps,
} from '../../lib/objectives/deferredObjectives/objectiveWrite';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { partialDouble } from '../helpers/partialDouble';

const link = (scheduleId: string, hour: number): ModePreparationChainLink => {
  const at = `${String(hour).padStart(2, '0')}:00`;
  return {
    scheduleId, at, mode: scheduleId, atMs: Date.UTC(2026, 0, 1, hour),
    occurrenceKey: `2026-01-01|${at}`, prepare: true,
  };
};

const first = link('home', 6);
const second = link('office', 7);
const gap = 10_000;
const activePlans = partialDouble<DeferredObjectiveActivePlanRecorder>({
  markPending: vi.fn(), clearForDevice: vi.fn(), flushIfDirty: vi.fn(),
});
const history = partialDouble<DeferredObjectivePlanHistoryRecorder>({
  finalizeForUserChange: vi.fn(), finalizeElapsedDeadline: vi.fn(), flushIfDirty: vi.fn(),
});
const databases: UserdataDatabase[] = [];
afterEach(() => { databases.splice(0).forEach((db) => db.close()); });

const fixture = (deviceIds = ['heater']) => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  databases.push(db);
  const settings = new Map<string, unknown>();
  let chain: ModePreparationChainRead = [first, second];
  const occurrences = new Map<string, ModePreparationOccurrenceState>();
  const store = {
    get: (key: string) => settings.get(key),
    set: (key: string, value: unknown) => { settings.set(key, structuredClone(value)); },
    unset: (key: string) => { settings.delete(key); },
    getKeys: () => [...settings.keys()],
  };
  const writes = (nowMs: number): DeferredObjectiveDeviceWriteDeps => ({
    store, nowMs, activePlanRecorder: activePlans, planHistoryRecorder: history,
    readCurrentTaskEvaluation: () => undefined,
  });
  const create = () => new ModePreparationLifecycle({
    store: createModePreparationLifecycleStore(db),
    readChain: () => chain,
    readOccurrence: (occurrence) => occurrences.get(occurrence.scheduleId) ?? 'pending',
    plan: (links) => deviceIds.map((deviceId) => ({
      deviceId,
      deviceName: deviceId === 'heater' ? 'Heater' : deviceId,
      legs: links.filter((candidate) => candidate.prepare).map((candidate) => ({
        link: candidate, targetC: links.length > 1 ? 24 : 21, milestoneTargetC: 21,
      })),
    })),
    objectiveWrites: writes,
  });
  return { create, store, writes, occurrences,
    setChain: (value: ModePreparationChainRead) => { chain = value; },
    active: (deviceId = 'heater') => readObjectiveForDevice(store, deviceId) };
};

describe('mode preparation lifecycle', () => {
  it('holds the old slot for readiness while the scheduled mode action is pending, then advances', () => {
    const h = fixture();
    const lifecycle = h.create();
    expect(lifecycle.tick(first.atMs - gap)).toBe(true);
    expect(h.active()).toMatchObject({ preparation: { scheduleId: first.scheduleId }, targetTemperatureC: 24 });
    expect(lifecycle.tick(first.atMs - 1)).toBe(false);

    h.setChain([second]);
    expect(lifecycle.tick(first.atMs + gap)).toBe(false);
    expect(lifecycle.readReadinessTargets(first)).toEqual([{ deviceId: 'heater', targetC: 21 }]);
    expect(lifecycle.readPreviewParticipants(first)).toEqual([
      { deviceId: 'heater', deviceName: 'Heater', targetC: 21, atRisk: false },
    ]);
    expect(h.active()?.preparation?.scheduleId).toBe(first.scheduleId);
    h.occurrences.set(first.scheduleId, 'settled');
    expect(lifecycle.tick(first.atMs + 2 * gap)).toBe(true);
    expect(h.active()?.preparation?.scheduleId).toBe(second.scheduleId);
  });

  it('remembers a user takeover after clear and restart for the remaining chain only', () => {
    const h = fixture();
    const lifecycle = h.create();
    lifecycle.tick(first.atMs - 2 * gap);
    const { preparation: _preparation, ...userTask } = h.active()!;
    const writes = { ...h.writes(first.atMs - gap), recordPreparationTakeover: lifecycle.recordUserTakeover };
    expect(upsertObjectiveForDevice(writes, 'heater', 'Heater', userTask)).toEqual({ persisted: true });
    expect(lifecycle.readPreviewParticipants(first)).toEqual([]);
    clearObjectiveForDevice(writes, { deviceId: 'heater', deviceName: 'Heater' });
    expect(h.active()).toBeUndefined();

    h.setChain([second]);
    h.occurrences.set(first.scheduleId, 'settled');
    const restarted = h.create();
    expect(restarted.tick(first.atMs + gap)).toBe(false);
    expect(h.active()).toBeUndefined();
    h.occurrences.set(second.scheduleId, 'settled');
    const tomorrow = link('dinner', 12);
    h.setChain([tomorrow]);
    restarted.tick(second.atMs + 3 * 60_000);
    expect(restarted.tick(second.atMs + 4 * 60_000)).toBe(true);
    expect(h.active()?.preparation?.scheduleId).toBe(tomorrow.scheduleId);
  });

  it('extends the accepted chain when a later deadline enters the look-ahead and preserves takeovers', () => {
    const h = fixture(['heater', 'office-heater']);
    h.setChain([first]);
    const lifecycle = h.create();
    const initial = first.atMs - MAX_MODE_PREPARATION_LEAD_MS + gap;
    expect(lifecycle.tick(initial)).toBe(true);
    expect(h.active('office-heater')).toMatchObject({ targetTemperatureC: 21 });
    const { preparation: _preparation, ...userTask } = h.active()!;
    const writes = { ...h.writes(initial + gap), recordPreparationTakeover: lifecycle.recordUserTakeover };
    expect(upsertObjectiveForDevice(writes, 'heater', 'Heater', userTask)).toEqual({ persisted: true });
    clearObjectiveForDevice(writes, { deviceId: 'heater', deviceName: 'Heater' });

    h.setChain([first, second]);
    expect(lifecycle.tick(first.atMs - gap)).toBe(true);
    expect(h.active('office-heater')).toMatchObject({
      preparation: { scheduleId: first.scheduleId }, targetTemperatureC: 24,
    });
    expect(h.active()).toBeUndefined();

    h.setChain([second]);
    h.occurrences.set(first.scheduleId, 'settled');
    expect(lifecycle.tick(first.atMs + gap)).toBe(true);
    expect(h.active('office-heater')?.preparation?.scheduleId).toBe(second.scheduleId);
    expect(h.active()).toBeUndefined();
  });

  it('restores a completed user task when an accepted preparation chain is cancelled', () => {
    const h = fixture();
    const completed: DeferredObjectiveSettingsEntry = {
      kind: 'temperature', enforcement: 'soft', enabled: false,
      deadlineAtMs: first.atMs - 60_000, targetTemperatureC: 21, rescue: { exemptFromBudget: 'always' },
    };
    writeObjectiveForDevice(h.store, 'heater', completed);
    const lifecycle = h.create();
    expect(lifecycle.tick(first.atMs - gap)).toBe(true);
    expect(h.active()).not.toHaveProperty('rescue');
    h.setChain([]);
    expect(lifecycle.tick(first.atMs - 1)).toBe(true);
    expect(h.active()).toEqual(completed);
  });
});
