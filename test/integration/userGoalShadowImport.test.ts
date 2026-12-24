import { writeLegacyObjective } from '../helpers/legacyObjectiveFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EnergyTaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/energyDelivery';
import { createEnergyDeliveryStore } from '../../lib/objectives/deferredObjectives/energyDeliveryStore';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { createModePreparationLifecycleStore } from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import { resolveUserGoalAuthority } from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import { createUserGoalStore } from '../../lib/objectives/deferredObjectives/userGoalStore';
import type { ModePreparationChainLink } from '../../lib/ports/modePreparation';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';
import { writeEarlierPreparationChain } from '../helpers/modePreparationChainRows';
import { inertTaskDeliveryStore, noMeteredDraw } from '../helpers/deferredObjectiveWiringFixtures';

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
const AUTHORITY_MARK = 'authority:user_goals';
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
    resolve: (nowMs = NOW) => resolveUserGoalAuthority(db, settings, preparation, nowMs).kind,
    readMark: () => db.prepare('SELECT value FROM meta WHERE key = ?').get(AUTHORITY_MARK),
    // Rows a previous version wrote while settings still owned user goals.
    unmark: () => db.prepare('DELETE FROM meta WHERE key = ?').run(AUTHORITY_MARK),
    holdDisplaced: (entry = displaced) => writeEarlierPreparationChain(db, {
      anchor: link, links: [link], endsAtMs: link.atMs,
      participants: [{ deviceId: 'heater', deviceName: 'Heater', leg: { link, targetC: 22, milestoneTargetC: 21 },
        displacedUser: entry }],
    }),
  };
}

describe('user goal import', () => {
  it('keeps accepted stamps without writing settings and marks the store authoritative', () => {
    const { settings, store, resolve, readMark } = fixture();
    const entry: StoredObjectiveEntry = {
      ...target, goalIdentity: { version: 1, id: 'existing', revision: 3, startsAtMs: NOW - HOUR_MS },
    };
    writeLegacyObjective(settings, 'heater', entry);
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry, receipt: { kind: 'stamped' } } });
    expect(settings.get(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater`)).toEqual(entry);
    expect(settings.set).toHaveBeenCalledOnce();
    expect(settings.unset).not.toHaveBeenCalled();
    expect(readMark()).toEqual({ value: 'sqlite-v1' });
  });

  it('keeps the first migration boundary and ID of a row written before the store took over', () => {
    const { db, settings, store, resolve, unmark } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(resolve()).toBe('canonical');
    const first = store.read('heater');
    expect(first).toMatchObject({ kind: 'present', value: {
      entry: { goalIdentity: { id: expect.stringMatching(/^legacy:/), startsAtMs: NOW, revision: 1 } },
      receipt: { kind: 'migration', firstImportedAtMs: NOW },
    } });
    unmark();
    writeLegacyObjective(settings, 'heater', {
      targetTemperatureC: 23, deadlineAtMs: NOW + 2 * HOUR_MS, kind: 'temperature', enforcement: 'soft', enabled: true,
    });
    const writes = db.prepare('SELECT total_changes() AS n');
    const before = Number(writes.get()?.n);
    expect(resolve(NOW + HOUR_MS)).toBe('canonical');
    expect(store.read('heater')).toEqual(first);
    expect(writes.get()).toEqual({ n: before + 1 });
  });

  it('retains the old energy checkpoint before the first tick and after a restart', () => {
    const { db, settings, resolve, store } = fixture();
    const entry: StoredObjectiveEntry = {
      enabled: true, kind: 'energy', enforcement: 'soft', deadlineAtMs: NOW + 2 * HOUR_MS, targetEnergyKWh: 10,
    };
    writeLegacyObjective(settings, 'heater', entry);
    const energyStore = createEnergyDeliveryStore(db);
    const startedAtMs = NOW - HOUR_MS;
    energyStore.write([{
      deviceId: 'heater', deadlineAtMs: entry.deadlineAtMs, startedAtMs, deliveredKWh: 6,
      creditedThroughMs: NOW - 1,
    }]);

    const runningTracker = new EnergyTaskDeliveryTracker(createEnergyDeliveryStore(db), () => true, noMeteredDraw, inertTaskDeliveryStore);
    expect(runningTracker.getDeliveredKWh('heater', entry.deadlineAtMs)).toBe(6);
    expect(resolve()).toBe('canonical');
    const imported = store.read('heater');
    if (imported.kind !== 'present') throw Error('Expected the imported goal');
    const goal = imported.value.entry;
    expect(goal.goalIdentity).toMatchObject({ startsAtMs: NOW, legacyEnergyCredit: { kind: 'verified', startedAtMs } });
    const readEnergy = (tracker: EnergyTaskDeliveryTracker) => (
      tracker.getDeliveredKWh('heater', entry.deadlineAtMs, goal.goalIdentity)
    );
    expect(readEnergy(runningTracker)).toBe(6);
    expect(readEnergy(new EnergyTaskDeliveryTracker(createEnergyDeliveryStore(db), () => true, noMeteredDraw, inertTaskDeliveryStore))).toBe(6);

    const roster = { objectivesByDeviceId: { heater: goal } };
    runningTracker.observe([], roster, NOW);
    expect(energyStore.read()).toEqual([{
      deviceId: 'heater', deadlineAtMs: entry.deadlineAtMs, deliveredKWh: 6,
      goalId: goal.goalIdentity?.id, startedAtMs: NOW, creditedThroughMs: NOW,
    }]);
    const restarted = new EnergyTaskDeliveryTracker(createEnergyDeliveryStore(db), () => true, noMeteredDraw, inertTaskDeliveryStore);
    restarted.observe([], roster, NOW + HOUR_MS);
    expect(readEnergy(restarted)).toBe(6);
  });

  it('clips an edit before the first tick to the imported goal window', () => {
    const { db, settings, resolve, store } = fixture();
    const entry: StoredObjectiveEntry = {
      enabled: true, kind: 'energy', enforcement: 'soft', deadlineAtMs: NOW + 2 * HOUR_MS, targetEnergyKWh: 10,
    };
    writeLegacyObjective(settings, 'heater', entry);
    const energyStore = createEnergyDeliveryStore(db);
    energyStore.write([{
      deviceId: 'heater', deadlineAtMs: entry.deadlineAtMs, startedAtMs: NOW - 2 * HOUR_MS, deliveredKWh: 6,
    }]);

    const tracker = new EnergyTaskDeliveryTracker(createEnergyDeliveryStore(db), () => true, noMeteredDraw, inertTaskDeliveryStore);
    tracker.deviceDelivery.observe([{ id: 'heater', currentDrawKw: 2 }], NOW - HOUR_MS);
    expect(resolve()).toBe('canonical');
    const imported = store.read('heater');
    if (imported.kind !== 'present') throw Error('Expected the imported goal');
    const goal = imported.value.entry;
    const endingAtMs = NOW + HOUR_MS / 2;
    expect(tracker.readEndingEnergy('heater', entry.deadlineAtMs, goal.goalIdentity, endingAtMs)).toBe(7);
    expect(tracker.closeEnergySpan('heater', goal, endingAtMs))
      .toMatchObject({ startsAtMs: NOW, endsAtMs: endingAtMs });
    expect(energyStore.read()).toEqual([{
      deviceId: 'heater', deadlineAtMs: entry.deadlineAtMs, deliveredKWh: 7,
      goalId: goal.goalIdentity?.id, startedAtMs: NOW, creditedThroughMs: endingAtMs,
    }]);
  });

  it('ignores a legacy energy checkpoint from after the import time', () => {
    const { db, settings, resolve, store } = fixture();
    const entry: StoredObjectiveEntry = {
      enabled: true, kind: 'energy', enforcement: 'soft', deadlineAtMs: NOW + 2 * HOUR_MS, targetEnergyKWh: 10,
    };
    writeLegacyObjective(settings, 'heater', entry);
    createEnergyDeliveryStore(db).write([{
      deviceId: 'heater', deadlineAtMs: entry.deadlineAtMs, startedAtMs: NOW + 1,
      deliveredKWh: 6, creditedThroughMs: NOW + 2,
    }]);
    expect(resolve()).toBe('canonical');
    const imported = store.read('heater');
    if (imported.kind !== 'present') throw Error('Expected the imported goal');
    expect(imported.value.entry.goalIdentity?.legacyEnergyCredit).toEqual({ kind: 'start_fresh' });
    const tracker = new EnergyTaskDeliveryTracker(createEnergyDeliveryStore(db), () => true, noMeteredDraw, inertTaskDeliveryStore);
    expect(tracker.getDeliveredKWh('heater', entry.deadlineAtMs, imported.value.entry.goalIdentity)).toBe(0);
  });

  it('replaces a row written before the store took over with the live settings', () => {
    const { settings, store, resolve, unmark, holdDisplaced } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(resolve()).toBe('canonical');
    unmark();
    const changed: StoredObjectiveEntry = { ...target, targetTemperatureC: 24 };
    writeLegacyObjective(settings, 'heater', changed);
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry: changed } });

    unmark();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', preparationEntry);
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry: displaced } });
  });

  it('recovers the disabled displaced user for the exact accepted preparation origin', () => {
    const { settings, store, resolve, holdDisplaced } = fixture();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', preparationEntry);
    expect(resolve()).toBe('canonical');
    const imported = store.read('heater');
    expect(imported).toMatchObject({ kind: 'present', value: {
      entry: displaced, receipt: { firstImportedAtMs: NOW },
    } });
    expect(imported.kind === 'present' && imported.value.entry.goalIdentity).toBeUndefined();
  });

  it('recovers no displaced user for a different preparation origin', () => {
    const { settings, store, resolve, holdDisplaced } = fixture();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', {
      ...preparationEntry, preparation: { ...link, mode: 'a different mode' },
    });
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toEqual({ kind: 'absent' });
  });

  it('takes a present user slot ahead of a matching displaced copy', () => {
    const { settings, store, resolve, holdDisplaced } = fixture();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', target);
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry: target } });
  });

  it('defers an unreadable listed objective and takes a trusted empty roster', () => {
    const { settings, store, resolve, readMark, unmark } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(resolve()).toBe('canonical');
    const original = store.read('heater');
    unmark();
    settings.get.mockReturnValueOnce(undefined);
    expect(resolve()).toBe('unavailable');
    expect(store.read('heater')).toEqual(original);
    expect(readMark()).toBeUndefined();

    settings.unset(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater`);
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toEqual({ kind: 'absent' });
  });

  it('defers a partial legacy read that reports conflicting keys for one device', () => {
    const { settings, store, resolve, readMark } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    settings.set(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater `, { ...target, targetTemperatureC: 25 });
    expect(resolve()).toBe('unavailable');
    expect(store.read('heater')).toEqual({ kind: 'absent' });
    expect(readMark()).toBeUndefined();
  });

  it('imports a goal stored under a whitespace-padded device id and ignores every other key', () => {
    const { settings, store, resolve } = fixture();
    // An outside writer once stored a roster under the retired plural key; the
    // import must neither take it nor go unavailable over it.
    settings.set('capacity_limit_kw', 5);
    settings.set('deferred_objectives', { objectivesByDeviceId: { ghost: target } });
    writeLegacyObjective(settings, ' heater ', target);
    expect(resolve()).toBe('canonical');
    const imported = store.readAll();
    expect(imported.kind === 'present' ? [...imported.byDeviceId.keys()] : imported).toEqual(['heater']);
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry: { targetTemperatureC: 23 } } });
  });

  it.each([
    ['null', null],
    ['a string', `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater`],
    ['a mixed array', ['capacity_limit_kw', 42]],
  ])('defers the import when the key list is %s', (_label, malformedKeys) => {
    const { settings, store, resolve, readMark } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    settings.getKeys.mockReturnValue(malformedKeys as string[]);
    expect(resolve()).toBe('unavailable');
    expect(store.read('heater')).toEqual({ kind: 'absent' });
    expect(readMark()).toBeUndefined();
  });

  it('recovers matching displaced entries and retires a damaged chain atomically', () => {
    const { db, preparation, settings, store, resolve, holdDisplaced, readMark } = fixture();
    holdDisplaced();
    writeLegacyObjective(settings, 'heater', preparationEntry);
    const accepted = preparation.read();
    expect(accepted.kind).toBe('accepted');
    if (accepted.kind !== 'accepted') throw Error('Expected the accepted preparation fixture');
    const damaged = { ...accepted.chain, participants: [...accepted.chain.participants, {}] };
    db.prepare('UPDATE mode_preparation_chain SET state = ? WHERE id = 1').run(JSON.stringify(damaged));
    writeLegacyObjective(settings, 'another-heater', target);
    const damagedRead = preparation.read();
    expect(damagedRead).toMatchObject({ kind: 'damaged', recoverableParticipants: [{ deviceId: 'heater' }] });

    db.exec(`CREATE TRIGGER reject_authority BEFORE INSERT ON meta WHEN NEW.key = 'authority:user_goals'
      BEGIN SELECT RAISE(ABORT, 'authority write refused'); END;`);
    expect(resolve()).toBe('unavailable');
    expect(readMark()).toBeUndefined();
    expect(store.read('heater')).toEqual({ kind: 'absent' });
    expect(store.read('another-heater')).toEqual({ kind: 'absent' });
    expect(preparation.read()).toEqual(damagedRead);

    db.exec('DROP TRIGGER reject_authority');
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toMatchObject({ kind: 'present', value: { entry: displaced } });
    expect(store.read('another-heater')).toMatchObject({ kind: 'present', value: { entry: target } });
    expect(preparation.read()).toEqual({ kind: 'empty' });
  });

  it('preserves unreadable rows and neither overwrites nor drops them', () => {
    const { db, settings, store, resolve, readMark } = fixture();
    const damage = '{"value":';
    db.prepare('INSERT INTO user_goals (device_id, value_json) VALUES (?, ?)').run('heater', damage);
    const readRaw = () => db.prepare('SELECT value_json FROM user_goals WHERE device_id = ?').get('heater');
    expect(store.read('heater')).toEqual({ kind: 'unavailable' });
    expect(store.read('missing')).toEqual({ kind: 'absent' });
    expect(store.readAll()).toEqual({ kind: 'unavailable' });
    writeLegacyObjective(settings, 'heater', target);
    expect(resolve()).toBe('unavailable');
    expect(readRaw()).toEqual({ value_json: damage });
    expect(readMark()).toBeUndefined();
  });

  it('rejects a row copied to another device without retiring either row', () => {
    const { db, settings, store, resolve } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(resolve()).toBe('canonical');
    db.prepare(`INSERT INTO user_goals (device_id, value_json)
      SELECT 'other', value_json FROM user_goals WHERE device_id = 'heater'`).run();
    expect(store.read('other')).toEqual({ kind: 'unavailable' });
    expect(store.read('heater')).toMatchObject({ kind: 'present' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_goals').get()).toEqual({ n: 2 });
  });

  it.each(['changed', 'unavailable'])('rolls back after a %s final source read', (change) => {
    const { settings, store, resolve, db, readMark, unmark } = fixture();
    writeLegacyObjective(settings, 'heater', target);
    expect(resolve()).toBe('canonical');
    const original = store.read('heater');
    unmark();
    settings.unset(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater`);
    writeLegacyObjective(settings, 'charger', target);
    settings.getKeys.mockReturnValueOnce([`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}charger`]).mockImplementationOnce(() => {
      if (change === 'unavailable') throw Error('Settings reading failed');
      return [];
    });
    expect(resolve()).toBe('unavailable');
    expect(db.rollbacks()).toBe(1);
    expect(readMark()).toBeUndefined();
    expect(store.read('heater')).toEqual(original);
    expect(store.read('charger')).toEqual({ kind: 'absent' });
    expect(resolve()).toBe('canonical');
    expect(store.read('heater')).toEqual({ kind: 'absent' });
    expect(store.read('charger')).toMatchObject({ kind: 'present' });
  });

  it('rolls back all rows on a failed SQLite write', () => {
    const { db, settings, store, resolve, readMark } = fixture();
    db.exec(`CREATE TRIGGER reject_charger BEFORE INSERT ON user_goals WHEN NEW.device_id = 'z'
      BEGIN SELECT RAISE(ABORT, 'write refused'); END;`);
    writeLegacyObjective(settings, 'a', target);
    writeLegacyObjective(settings, 'z', target);
    expect(resolve()).toBe('unavailable');
    expect(db.rollbacks()).toBe(1);
    expect(readMark()).toBeUndefined();
    expect(store.readAll()).toEqual({ kind: 'present', byDeviceId: new Map() });
    expect(settings.get(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}a`)).toEqual(target);
  });
});
