import { writeLegacyObjective } from '../helpers/legacyObjectiveFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { createModePreparationLifecycleStore } from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { readObjectiveForDeviceState } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { refreshUserGoalShadow } from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import { createUserGoalStore } from '../../lib/objectives/deferredObjectives/userGoalStore';
import type { ModePreparationChainLink } from '../../lib/ports/modePreparation';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';

const NOW = Date.UTC(2026, 0, 1, 5);
const HOUR_MS = 60 * 60 * 1000;
const link: ModePreparationChainLink = {
  scheduleId: 'schedule', mode: 'home', prepare: true, at: '06:00',
  occurrenceKey: '2026-01-01|06:00', atMs: NOW + HOUR_MS,
};
const target: StoredObjectiveEntry = {
  kind: 'temperature', enabled: true, enforcement: 'soft', deadlineAtMs: NOW + 2 * HOUR_MS, targetTemperatureC: 23,
};
const preparationEntry: StoredObjectiveEntry = {
  kind: 'temperature', enabled: true, enforcement: 'soft', deadlineAtMs: link.atMs, targetTemperatureC: 21,
  preparation: link,
};
const displaced: StoredObjectiveEntry = {
  ...target, enabled: false, deadlineAtMs: NOW - 1, rescue: { exemptFromBudget: 'always' },
};
const databases: UserdataDatabase[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));

function fixture() {
  const values = new Map<string, unknown>();
  const settings = {
    get: vi.fn((key: string) => values.get(key)),
    getKeys: vi.fn(() => [...values.keys()]),
    set: vi.fn((key: string, value: unknown) => { values.set(key, value); }),
    unset: vi.fn((key: string) => { values.delete(key); }),
  };
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  databases.push(db);
  const preparation = createModePreparationLifecycleStore(db);
  const store = createUserGoalStore(db);
  return {
    settings, db, preparation, store,
    refresh: (nowMs = NOW) => refreshUserGoalShadow(db, settings, preparation, nowMs),
    holdDisplaced: (entry = displaced) => preparation.save({
      anchor: link, links: [link], endsAtMs: link.atMs,
      participants: [{ deviceId: 'heater', deviceName: 'Heater', leg: { link, targetC: 22, milestoneTargetC: 21 },
        displacedUser: entry }],
    }),
  };
}

describe('user goal shadow import', () => {
  it('keeps accepted stamps, leaves legacy authoritative and writes no authority mark', () => {
    const { db, settings, store, refresh } = fixture();
    const entry: StoredObjectiveEntry = {
      ...target, goalIdentity: { version: 1, id: 'existing', revision: 3, startsAtMs: NOW - HOUR_MS },
    };
    writeLegacyObjective(settings, 'heater', entry);
    expect(refresh()).toEqual({ kind: 'ready' });
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry, receipt: { kind: 'stamped' } } });
    expect(readObjectiveForDeviceState(settings, 'heater')).toEqual({ state: 'present', entry });
    expect(settings.set).toHaveBeenCalledOnce();
    expect(settings.unset).not.toHaveBeenCalled();
    expect(db.prepare('SELECT key FROM meta').all()).toEqual([]);
  });

  it('retains the first migration boundary and deterministic ID across repeated boot reads', () => {
    const { db, settings, store, refresh, preparation } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(refresh()).toEqual({ kind: 'ready' });
    const first = store.read('heater');
    expect(first).toMatchObject({ kind: 'present', value: {
      entry: { goalIdentity: { id: expect.stringMatching(/^legacy:/), startsAtMs: NOW, revision: 1 } },
      receipt: { kind: 'migration', firstImportedAtMs: NOW },
    } });
    writeLegacyObjective(settings, 'heater', {
      targetTemperatureC: 23, deadlineAtMs: NOW + 2 * HOUR_MS, kind: 'temperature', enforcement: 'soft', enabled: true,
    });
    const writes = db.prepare('SELECT total_changes() AS n');
    const before = writes.get();
    expect(refreshUserGoalShadow(db, settings, preparation, NOW + HOUR_MS)).toEqual({ kind: 'ready' });
    expect(createUserGoalStore(db).read('heater')).toEqual(first);
    expect(writes.get()).toEqual(before);
  });

  it('recovers the disabled displaced user and grants only for the exact accepted preparation origin', () => {
    const { settings, store, refresh, holdDisplaced } = fixture();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', preparationEntry);
    expect(refresh()).toEqual({ kind: 'ready' });
    const imported = store.read('heater');
    expect(imported).toMatchObject({ kind: 'present', value: {
      entry: displaced, receipt: { firstImportedAtMs: NOW },
    } });
    expect(imported.kind === 'present' && imported.value.entry.goalIdentity).toBeUndefined();

    writeLegacyObjective(settings, 'heater', {
      ...preparationEntry, preparation: { ...link, mode: 'a different mode' },
    });
    expect(refresh()).toEqual({ kind: 'ready' });
    expect(store.read('heater')).toEqual({ kind: 'absent' });
  });

  it('takes a present user slot ahead of a matching displaced copy during a cross-store write', () => {
    const { settings, store, refresh, holdDisplaced } = fixture();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', target);
    expect(refresh()).toEqual({ kind: 'ready' });
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry: target } });
    writeLegacyObjective(settings, 'heater', preparationEntry);
    expect(refresh()).toEqual({ kind: 'ready' });
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry: displaced } });
  });

  it('distinguishes a trusted empty roster from an unreadable listed objective', () => {
    const { settings, store, refresh } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(refresh()).toEqual({ kind: 'ready' });
    const original = store.read('heater');
    settings.get.mockReturnValueOnce(undefined);
    expect(refresh()).toEqual({ kind: 'pending', reason: 'source_unavailable' });
    expect(store.read('heater')).toEqual(original);

    settings.unset(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater`);
    expect(refresh()).toEqual({ kind: 'ready' });
    expect(store.read('heater')).toEqual({ kind: 'absent' });
  });

  it('defers a partial legacy read that reports conflicting keys for one device', () => {
    const { settings, store, refresh } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(refresh()).toEqual({ kind: 'ready' });
    const first = store.read('heater');
    settings.set(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater `, { ...target, targetTemperatureC: 25 });
    expect(refresh()).toEqual({ kind: 'pending', reason: 'source_unavailable' });
    expect(store.read('heater')).toEqual(first);
  });

  it('defers a damaged preparation chain even when it could recover a displaced entry', () => {
    const { db, preparation, settings, store, refresh, holdDisplaced } = fixture();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', preparationEntry);
    const accepted = preparation.read();
    expect(accepted.kind).toBe('accepted');
    if (accepted.kind !== 'accepted') throw Error('Expected the accepted preparation fixture');
    const damaged = { ...accepted.chain, participants: [...accepted.chain.participants, {}] };
    db.prepare('UPDATE mode_preparation_chain SET state = ? WHERE id = 1').run(JSON.stringify(damaged));
    expect(preparation.read()).toMatchObject({ kind: 'damaged', recoverableParticipants: [{ deviceId: 'heater' }] });
    expect(refresh()).toEqual({ kind: 'pending', reason: 'source_unavailable' });
    expect(store.read('heater')).toEqual({ kind: 'absent' });
  });

  it('preserves unreadable rows and neither overwrites nor drops them on a shadow boot', () => {
    const { db, settings, store, refresh } = fixture();
    const damage = '{"value":';
    db.prepare('INSERT INTO user_goals (device_id, value_json) VALUES (?, ?)').run('heater', damage);
    const readRaw = () => db.prepare('SELECT value_json FROM user_goals WHERE device_id = ?').get('heater');
    expect(store.read('heater')).toEqual({ kind: 'unavailable' });
    expect(store.read('missing')).toEqual({ kind: 'absent' });
    expect(store.readAll()).toEqual({ kind: 'unavailable' });
    writeLegacyObjective(settings, 'heater', target);
    expect(refresh()).toEqual({ kind: 'pending', reason: 'store_unavailable' });
    expect(readRaw()).toEqual({ value_json: damage });
  });

  it('rejects a row copied to another device without retiring either row', () => {
    const { db, settings, store, refresh } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(refresh()).toEqual({ kind: 'ready' });
    db.prepare(`INSERT INTO user_goals (device_id, value_json)
      SELECT 'other', value_json FROM user_goals WHERE device_id = 'heater'`).run();
    expect(store.read('other')).toEqual({ kind: 'unavailable' });
    expect(store.read('heater')).toMatchObject({ kind: 'present' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_goals').get()).toEqual({ n: 2 });
  });

  it.each(['changed', 'unavailable'])('rolls back after a %s final source read', (change) => {
    const { settings, store, refresh, db } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(refresh()).toEqual({ kind: 'ready' });
    const original = store.read('heater');
    settings.unset(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater`);
    writeLegacyObjective(settings, 'charger', target);
    settings.getKeys.mockReturnValueOnce([`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}charger`]).mockImplementationOnce(() => {
      if (change === 'unavailable') throw Error('Settings reading failed');
      return [];
    });
    expect(refresh()).toEqual({ kind: 'pending', reason: change === 'changed' ? 'source_changed' : 'source_unavailable' });
    expect(db.rollbacks()).toBe(1);
    expect(store.read('heater')).toEqual(original);
    expect(store.read('charger')).toEqual({ kind: 'absent' });
    expect(refresh()).toEqual({ kind: 'ready' });
    expect(store.read('heater')).toEqual({ kind: 'absent' });
    expect(store.read('charger')).toMatchObject({ kind: 'present' });
  });

  it('rolls back all rows on a failed SQLite write', () => {
    const { db, settings, store, refresh } = fixture();
    db.exec(`CREATE TRIGGER reject_charger BEFORE INSERT ON user_goals WHEN NEW.device_id = 'z'
      BEGIN SELECT RAISE(ABORT, 'write refused'); END;`);
    writeLegacyObjective(settings, 'a', target);
    writeLegacyObjective(settings, 'z', target);
    expect(refresh()).toEqual({ kind: 'pending', reason: 'store_unavailable' });
    expect(db.rollbacks()).toBe(1);
    expect(store.readAll()).toEqual({ kind: 'present', byDeviceId: new Map() });
    expect(readObjectiveForDeviceState(settings, 'a')).toEqual({ state: 'present', entry: target });
  });
});
