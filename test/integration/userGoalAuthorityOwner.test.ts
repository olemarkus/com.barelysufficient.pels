import { writeLegacyObjective } from '../helpers/legacyObjectiveFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import type { ModePreparationGoalProducer } from '../../lib/objectives/deferredObjectives/modePreparationGoalProducer';
import { createModePreparationLifecycleStore } from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { readObjectiveForDeviceState } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { resolveUserGoalAuthority } from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import {
  USER_GOAL_IMPORT_MAX_RETRY_TICKS, UserGoalAuthorityOwner,
} from '../../lib/objectives/deferredObjectives/userGoalAuthorityOwner';
import { bindCanonicalUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/userGoalStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { partialDouble } from '../helpers/partialDouble';
import { captureLogger } from '../utils/loggerCapture';

const NOW = 1_000;
const TICK_MS = 30_000;
const goal = {
  kind: 'temperature', enabled: true, enforcement: 'soft', deadlineAtMs: 10 * 3_600_000, targetTemperatureC: 22,
} satisfies StoredObjectiveEntry;
const databases: UserdataDatabase[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
});

function fixture() {
  const values = new Map<string, unknown>();
  let keysFail = false;
  const settings = {
    get: vi.fn((key: string) => values.get(key)),
    getKeys: vi.fn(() => {
      if (keysFail) throw new Error('Temporary settings failure');
      return [...values.keys()];
    }),
    set: vi.fn((key: string, value: unknown) => { values.set(key, value); }),
    unset: vi.fn((key: string) => { values.delete(key); }),
  };
  writeLegacyObjective(settings, 'heater', goal);
  settings.set.mockClear();
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  databases.push(db);
  const preparation = createModePreparationLifecycleStore(db);
  const publish = vi.fn();
  const producer = partialDouble<ModePreparationGoalProducer>({ tick: vi.fn(() => false) });
  const createProducer = vi.fn(() => producer);
  const boot = (nowMs: number) => new UserGoalAuthorityOwner({
    resolve: (now) => resolveUserGoalAuthority(db, settings, preparation, now),
    bindCanonical: (goals) => bindCanonicalUserObjectiveRepository(goals, publish),
    publish,
  }, nowMs);
  const readMark = () => db.prepare("SELECT value FROM meta WHERE key = 'authority:user_goals'").get();
  return {
    settings, publish, producer, createProducer, boot, readMark,
    failKeys: (fail: boolean) => { keysFail = fail; },
  };
}

/** Tick until the owner stops answering unavailable, or give up after `limit` ticks. */
function ticksUntilCanonical(owner: UserGoalAuthorityOwner, startMs: number, limit: number): number {
  for (let tick = 1; tick <= limit; tick += 1) {
    owner.tick(startMs + tick * TICK_MS);
    if (owner.kind === 'canonical') return tick;
  }
  return -1;
}

describe('user goal import retry', () => {
  it('imports on a later tick after the clock and then the source were unavailable, and starts preparation', () => {
    const h = fixture();
    const logs = captureLogger('info');
    const owner = h.boot(Number.NaN);
    owner.attachPreparation(h.createProducer);
    expect(owner.kind).toBe('unavailable');
    expect(readObjectiveForDeviceState(owner.readStore(), 'heater')).toEqual({ state: 'unavailable' });
    expect(owner.readPreparationGoals()).toBeUndefined();
    expect(owner.previewPreparation(() => [])).toBe('paused');
    expect(h.createProducer).not.toHaveBeenCalled();

    h.failKeys(true);
    expect(owner.tick(NOW)).toBe(false);
    expect(owner.kind).toBe('unavailable');
    expect(logs.findEvents('user_goal_import_pending').map(({ reason }) => reason))
      .toEqual(['clock_unavailable', 'source_unavailable']);

    h.failKeys(false);
    const established = ticksUntilCanonical(owner, NOW, 2);
    expect(established).toBe(2);
    expect(readObjectiveForDeviceState(owner.readStore(), 'heater'))
      .toMatchObject({ state: 'present', entry: { targetTemperatureC: 22 } });
    expect(h.readMark()).toEqual({ value: 'sqlite-v1' });
    expect(h.publish).toHaveBeenCalledOnce();
    expect(h.createProducer).toHaveBeenCalledOnce();
    expect(owner.readPreparationGoals()).toBe(h.producer);
    expect(owner.previewPreparation((goals) => (goals === h.producer ? [] : 'paused'))).toEqual([]);
    expect(logs.findEvents('user_goal_import_completed')).toHaveLength(1);
    expect(h.settings.set).not.toHaveBeenCalled();
    expect(h.settings.unset).not.toHaveBeenCalled();

    owner.tick(NOW + 10 * TICK_MS);
    expect(h.producer.tick).toHaveBeenCalledWith(NOW + 10 * TICK_MS);
    expect(h.createProducer).toHaveBeenCalledOnce();
    logs.restore();
  });

  it('keeps Smart tasks paused while the source stays unreadable, backing off without writes or repeated logs', () => {
    const h = fixture();
    h.failKeys(true);
    const logs = captureLogger('info');
    const owner = h.boot(NOW);
    owner.attachPreparation(h.createProducer);
    h.settings.getKeys.mockClear();

    const ticks = 60;
    expect(ticksUntilCanonical(owner, NOW, ticks)).toBe(-1);
    expect(owner.kind).toBe('unavailable');
    // Retried on ticks 1, 3, 7, 15, 25, 35, 45 and 55: the wait doubles to its cap.
    expect(h.settings.getKeys).toHaveBeenCalledTimes(8);
    expect(USER_GOAL_IMPORT_MAX_RETRY_TICKS).toBe(10);
    expect(logs.findEvents('user_goal_import_pending')).toHaveLength(1);
    expect(h.readMark()).toBeUndefined();
    expect(h.settings.set).not.toHaveBeenCalled();
    expect(h.settings.unset).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.createProducer).not.toHaveBeenCalled();
    logs.restore();
  });

  it('builds preparation at once when user goals are canonical at boot', () => {
    const h = fixture();
    const owner = h.boot(NOW);
    expect(owner.kind).toBe('canonical');
    expect(h.publish).toHaveBeenCalledOnce();
    owner.attachPreparation(h.createProducer);
    expect(owner.readPreparationGoals()).toBe(h.producer);
    owner.detachPreparation();
    expect(owner.readPreparationGoals()).toBeUndefined();
  });
});
