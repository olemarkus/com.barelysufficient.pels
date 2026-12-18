import { bindLegacyUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { writeLegacyObjective } from '../helpers/legacyObjectiveFixture';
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
  readObjectiveForDevice, readObjectiveForDeviceState,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import {
  cancelUserObjectiveForDevice, clearUserObjectiveForDevice, writeObjective,
  type DeferredObjectiveDeviceWriteDeps,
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
  const persistence = createModePreparationLifecycleStore(db);
  const settings = new Map<string, unknown>();
  let chain: ModePreparationChainRead = [first, second];
  let planningUnavailable = false;
  const occurrences = new Map<string, ModePreparationOccurrenceState>();
  const store = {
    get: (key: string) => settings.get(key),
    set: (key: string, value: unknown) => { settings.set(key, structuredClone(value)); },
    unset: (key: string) => { settings.delete(key); },
    getKeys: () => [...settings.keys()],
  };
  const writes = (nowMs: number, owner?: ModePreparationLifecycle): DeferredObjectiveDeviceWriteDeps => ({
    store: bindLegacyUserObjectiveRepository(store, undefined, owner && (() => owner)), nowMs, activePlanRecorder: activePlans, planHistoryRecorder: history,
    hoursRemaining: { forgetDevice: vi.fn() },
    resolveDeviceHomeScope: () => 'main',
    validateUserGoal: (_deviceId, entry) => ({ accepted: true, entry }),
    readCurrentTaskEvaluation: () => undefined,
  });
  const create = () => new ModePreparationLifecycle({
    store: persistence,
    readChain: () => chain,
    readOccurrence: (occurrence) => occurrences.get(occurrence.scheduleId) ?? 'pending',
    plan: (links) => planningUnavailable ? 'unavailable' : deviceIds.map((deviceId) => ({
      deviceId,
      deviceName: deviceId === 'heater' ? 'Heater' : deviceId,
      legs: links.filter((candidate) => candidate.prepare).map((candidate) => ({
        link: candidate, targetC: links.length > 1 ? 24 : 21, milestoneTargetC: 21,
      })),
    })),
    objectiveWrites: writes,
  });
  return { create, store, writes, occurrences, db, persistence,
    setChain: (value: ModePreparationChainRead) => { chain = value; },
    setPlanningUnavailable: () => { planningUnavailable = true; },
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
    const writes = h.writes(first.atMs - gap, lifecycle);
    expect(writeObjective(writes, { intent: 'deadline', deviceId: 'heater', deviceName: 'Heater', entry: userTask })).toEqual({ persisted: true });
    expect(lifecycle.readPreviewParticipants(first)).toEqual([]);
    clearUserObjectiveForDevice(writes, { deviceId: 'heater', deviceName: 'Heater' });
    expect(h.active()).toBeUndefined();
    expect(lifecycle.readBlockedPreviewDevices(second, first.atMs - gap)).toEqual(new Set(['heater']));

    h.setChain([second]);
    h.occurrences.set(first.scheduleId, 'settled');
    const restarted = h.create();
    expect(restarted.tick(first.atMs + gap)).toBe(false);
    expect(h.active()).toBeUndefined();
    h.occurrences.set(second.scheduleId, 'settled');
    const tomorrow = link('dinner', 12);
    h.setChain([tomorrow]);
    expect(restarted.readBlockedPreviewDevices(tomorrow, second.atMs + gap)).toEqual(new Set());
    restarted.tick(second.atMs + 3 * 60_000);
    expect(restarted.tick(second.atMs + 4 * 60_000)).toBe(true);
    expect(h.active()?.preparation?.scheduleId).toBe(tomorrow.scheduleId);
  });

  it('keeps preparing if the user slot write throws before persisting', () => {
    const h = fixture();
    const lifecycle = h.create();
    lifecycle.tick(first.atMs - 2 * gap);
    const { preparation: _preparation, ...userTask } = h.active()!;
    const writes = h.writes(first.atMs - gap, lifecycle);
    vi.spyOn(h.store, 'set').mockImplementationOnce(() => { throw new Error('write failed'); });
    expect(() => writeObjective(writes, { intent: 'deadline', deviceId: 'heater', deviceName: 'Heater', entry: userTask })).toThrow('write failed');
    expect(h.active()?.preparation?.scheduleId).toBe(first.scheduleId);
    expect(lifecycle.readPreviewParticipants(first)).toHaveLength(1);
    expect(h.create().tick(first.atMs - 1)).toBe(false);
    expect(h.active()?.preparation?.scheduleId).toBe(first.scheduleId);
  });

  it('remembers the user takeover when setting the slot persisted before a listener threw', () => {
    const h = fixture();
    const lifecycle = h.create();
    lifecycle.tick(first.atMs - 2 * gap);
    const { preparation: _preparation, ...userTask } = h.active()!;
    const writes = h.writes(first.atMs - gap, lifecycle);
    const set = h.store.set;
    vi.spyOn(h.store, 'set').mockImplementationOnce((key, value) => {
      set(key, value);
      throw new Error('listener failed');
    });
    expect(() => writeObjective(writes, { intent: 'deadline', deviceId: 'heater', deviceName: 'Heater', entry: userTask })).toThrow('listener failed');
    expect(h.active()).toMatchObject(userTask);
    clearUserObjectiveForDevice(h.writes(first.atMs - 1), { deviceId: 'heater', deviceName: 'Heater' });
    expect(h.create().tick(first.atMs - 1)).toBe(false);
    expect(h.active()).toBeUndefined();
  });

  it('clears the archived user task while leaving the active preparation slot alone', () => {
    const h = fixture();
    writeLegacyObjective(h.store, 'heater', {
      kind: 'temperature', enforcement: 'soft', enabled: false,
      deadlineAtMs: first.atMs - 60_000, targetTemperatureC: 21,
    });
    const lifecycle = h.create();
    lifecycle.tick(first.atMs - gap);
    const writes = h.writes(first.atMs - 1, lifecycle);
    const heater = { deviceId: 'heater', deviceName: 'Heater' };
    expect(cancelUserObjectiveForDevice(writes, heater)).toBe('not_found');
    vi.spyOn(h.store, 'get').mockReturnValueOnce(undefined);
    expect(cancelUserObjectiveForDevice(writes, heater)).toBe('unavailable');
    clearUserObjectiveForDevice(writes, heater);
    expect(h.active()?.preparation?.scheduleId).toBe(first.scheduleId);
    h.setChain([]);
    expect(h.create().tick(first.atMs - 1)).toBe(true);
    expect(h.active()).toBeUndefined();
  });

  it('extends the accepted chain when a later deadline enters the look-ahead and preserves takeovers', () => {
    const h = fixture(['heater', 'office-heater']);
    h.setChain([first]);
    const lifecycle = h.create();
    const initial = first.atMs - MAX_MODE_PREPARATION_LEAD_MS + gap;
    expect(lifecycle.tick(initial)).toBe(true);
    expect(h.active('office-heater')).toMatchObject({ targetTemperatureC: 21 });
    const { preparation: _preparation, ...userTask } = h.active()!;
    const writes = h.writes(initial + gap, lifecycle);
    expect(writeObjective(writes, { intent: 'deadline', deviceId: 'heater', deviceName: 'Heater', entry: userTask })).toEqual({ persisted: true });
    clearUserObjectiveForDevice(writes, { deviceId: 'heater', deviceName: 'Heater' });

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

  it.each(['deadline', 'submit'] as const)('checks grants for a %s over a legacy preparation', (intent) => {
    const h = fixture();
    const rescue = { limitLowerPriorityDevices: 'always' } as const;
    writeLegacyObjective(h.store, 'heater', {
      kind: 'temperature', enforcement: 'soft', enabled: false,
      deadlineAtMs: first.atMs - 60_000, targetTemperatureC: 21, rescue,
    });
    const lifecycle = h.create();
    lifecycle.tick(first.atMs - gap);
    const writes = h.writes(first.atMs - 1, lifecycle);
    const validateUserGoal = vi.fn(writes.validateUserGoal);
    const command = {
      intent, deviceId: 'heater', deviceName: 'Heater',
      entry: { kind: 'temperature', enforcement: 'soft', enabled: true, deadlineAtMs: second.atMs, targetTemperatureC: 24 },
    } as const;
    expect(writeObjective({ ...writes, validateUserGoal }, command)).toEqual({ persisted: true });
    const standing = intent === 'deadline' ? rescue : undefined;
    expect(validateUserGoal).toHaveBeenCalledWith('heater', expect.anything(), standing);
    expect(h.active()?.rescue).toEqual(standing);
  });

  it('restores a completed user task when an accepted preparation chain is cancelled', () => {
    const h = fixture();
    const completed: DeferredObjectiveSettingsEntry = {
      kind: 'temperature', enforcement: 'soft', enabled: false,
      deadlineAtMs: first.atMs - 60_000, targetTemperatureC: 21, rescue: { exemptFromBudget: 'always' },
    };
    const goalIdentity = { version: 1, id: 'completed', revision: 3, startsAtMs: first.atMs - 3_600_000 } as const;
    writeLegacyObjective(h.store, 'heater', { ...completed, goalIdentity });
    const lifecycle = h.create();
    expect(lifecycle.tick(first.atMs - gap)).toBe(true);
    expect(h.active()).not.toHaveProperty('rescue');
    h.setChain([]);
    expect(h.create().tick(first.atMs - 1)).toBe(true);
    expect(h.active()).toEqual({ ...completed, goalIdentity });
    expect(readObjectiveForDeviceState(h.store, 'heater')).toEqual({
      state: 'present', entry: { ...completed, goalIdentity },
    });
  });

  it('recovers a safely displaced user task from a damaged chain without altering other user tasks', () => {
    const h = fixture();
    const completed: DeferredObjectiveSettingsEntry = {
      kind: 'temperature', enforcement: 'soft', enabled: false,
      deadlineAtMs: first.atMs - 60_000, targetTemperatureC: 21, rescue: { exemptFromBudget: 'always' },
    };
    const other: DeferredObjectiveSettingsEntry = { ...completed, enabled: true, deadlineAtMs: second.atMs };
    writeLegacyObjective(h.store, 'heater', completed);
    writeLegacyObjective(h.store, 'other-heater', other);
    const lifecycle = h.create();
    expect(lifecycle.tick(first.atMs - gap)).toBe(true);
    const saved = h.persistence.read();
    if (saved.kind !== 'accepted') throw new Error('Expected an accepted preparation chain');
    const damage = {
      ...saved.chain,
      participants: saved.chain.participants.map((participant) => ({
        ...participant, leg: { ...participant.leg, targetC: 'damaged' },
      })),
    };
    h.db.prepare('UPDATE mode_preparation_chain SET state = ? WHERE id = 1').run(JSON.stringify(damage));
    h.setChain('unavailable');

    const set = vi.spyOn(h.store, 'set').mockImplementationOnce(() => { throw new Error('SDK unavailable'); });
    expect(lifecycle.tick(first.atMs - 2)).toBe(false);
    set.mockRestore();
    expect(h.persistence.read().kind).toBe('damaged');
    expect(h.active()).toHaveProperty('preparation');
    expect(lifecycle.isCurrent(h.active()!.preparation!)).toBe(false);

    expect(lifecycle.tick(first.atMs - 1)).toBe(true);
    expect(h.persistence.read()).toEqual({ kind: 'empty' });
    expect(h.active()).toEqual(completed);
    expect(h.active('other-heater')).toEqual(other);
  });

  it('retains an unreadable damaged row until the preparation slot is readable and retired', () => {
    const h = fixture();
    const lifecycle = h.create();
    lifecycle.tick(first.atMs - gap);
    h.db.prepare('UPDATE mode_preparation_chain SET state = ? WHERE id = 1').run('{');
    const get = vi.spyOn(h.store, 'get').mockImplementationOnce(() => undefined);
    expect(lifecycle.tick(first.atMs - 2)).toBe(false);
    get.mockRestore();
    expect(h.persistence.read().kind).toBe('damaged');
    expect(h.active()).toHaveProperty('preparation');

    expect(lifecycle.tick(first.atMs - 1)).toBe(true);
    expect(h.active()).toBeUndefined();
    expect(h.persistence.read()).toEqual({ kind: 'empty' });
  });

  it('keeps accepted preparation when the database or planner is temporarily unavailable', () => {
    const h = fixture();
    const lifecycle = h.create();
    expect(lifecycle.tick(first.atMs - gap)).toBe(true);
    const prepared = h.active()!;
    const read = vi.spyOn(h.persistence, 'read').mockImplementationOnce(() => { throw new Error('database is busy'); });
    expect(lifecycle.tick(first.atMs - 2)).toBe(false);
    read.mockRestore();
    expect(lifecycle.isCurrent(prepared.preparation!)).toBe(true);
    expect(h.active()).toEqual(prepared);

    const later = link('later', 8);
    h.setChain([first, second, later]);
    h.setPlanningUnavailable();
    expect(lifecycle.tick(first.atMs - 1)).toBe(false);
    expect(lifecycle.isCurrent(prepared.preparation!)).toBe(true);
    expect(lifecycle.isCurrent(later)).toBe(false);
    expect(h.active()).toEqual(prepared);
  });

  it('infers a persisted user takeover on restart even when its marker did not survive', () => {
    const h = fixture();
    const lifecycle = h.create();
    lifecycle.tick(first.atMs - gap);
    const { preparation: _preparation, ...entry } = h.active()!;
    const completed = { ...entry, enabled: false, targetTemperatureC: 22 };
    writeLegacyObjective(h.store, 'heater', completed);
    h.setChain([second]);
    h.occurrences.set(first.scheduleId, 'settled');
    const restarted = h.create();
    const restartAtMs = first.atMs + gap;
    const mark = vi.spyOn(h.persistence, 'recordTakeover').mockImplementationOnce(() => {
      throw new Error('database is busy');
    });
    expect(restarted.tick(restartAtMs)).toBe(false);
    expect(h.persistence.read()).toMatchObject({ kind: 'accepted', chain: {
      participants: [expect.objectContaining({ deviceId: 'heater' })],
    } });
    mark.mockRestore();
    expect(restarted.tick(restartAtMs + gap)).toBe(false);
    expect(h.active()).toEqual(completed);
    clearUserObjectiveForDevice(h.writes(restartAtMs + 2 * gap), { deviceId: 'heater', deviceName: 'Heater' });
    expect(restarted.tick(restartAtMs + 3 * gap)).toBe(false);
    expect(h.active()).toBeUndefined();
  });
});
