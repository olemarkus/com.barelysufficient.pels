import { writeLegacyObjective } from '../helpers/legacyObjectiveFixture';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { createModePreparationLifecycleStore } from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import {
  resolveUserGoalAuthority, type UserGoalAuthority,
} from '../../lib/objectives/deferredObjectives/shadowUserGoalImport';
import { createUserGoalStore, type CanonicalUserGoals } from '../../lib/objectives/deferredObjectives/userGoalStore';
import {
  backupUserdataIfDue, IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase,
} from '../../lib/store/userdataDatabase';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';

const NOW = 1_000;
const legacy = {
  kind: 'temperature', enabled: true, enforcement: 'soft', deadlineAtMs: 20_000, targetTemperatureC: 22,
} satisfies StoredObjectiveEntry;
const mark = 'authority:user_goals';
const identityKey = 'userdata_database_identity';
const registeredDatabases: UserdataDatabase[] = [];
const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  registeredDatabases.splice(0).forEach((db) => db.close());
  directories.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

function filepath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pels-goal-authority-'));
  directories.push(dir);
  return path.join(dir, 'pels.sqlite');
}

function fixture(location = IN_MEMORY_DATABASE) {
  const values = new Map<string, unknown>();
  const settings = {
    get: vi.fn((key: string) => values.get(key)),
    getKeys: vi.fn(() => [...values.keys()]),
    set: vi.fn((key: string, value: unknown) => { values.set(key, value); }),
    unset: vi.fn((key: string) => { values.delete(key); }),
  };
  const open = () => {
    const db = openUserdataDatabase(location);
    registeredDatabases.push(db);
    const preparation = createModePreparationLifecycleStore(db);
    return {
      db, preparation,
      resolve: (now = NOW) => resolveUserGoalAuthority(db, settings, preparation, now),
      readMark: () => db.prepare('SELECT value FROM meta WHERE key = ?').get(mark),
    };
  };
  return { settings, open };
}

function requireGoals(authority: UserGoalAuthority): CanonicalUserGoals {
  if (authority.kind !== 'canonical') throw Error('Expected canonical user goal authority');
  return authority.goals;
}

function readExpected(goals: CanonicalUserGoals, deviceId: string) {
  const read = goals.readGoal(deviceId);
  if (read.state !== 'present') throw Error('Expected an accepted user goal');
  return read;
}

function revision(entry: StoredObjectiveEntry, targetTemperatureC: number): StoredObjectiveEntry {
  const { goalIdentity } = entry;
  if (entry.kind !== 'temperature' || !goalIdentity) throw Error('Expected a stamped temperature goal');
  return { ...entry, targetTemperatureC, goalIdentity: { ...goalIdentity, revision: goalIdentity.revision + 1 } };
}

describe('user goal cutover', () => {
  it('re-reads the live legacy settings and gives canonical writes exclusive authority across restart', () => {
    const h = fixture(filepath());
    const first = h.open();
    writeLegacyObjective(h.settings, 'heater', { ...legacy, targetTemperatureC: 23 });
    const goals = requireGoals(first.resolve());
    expect(first.readMark()).toEqual({ value: 'sqlite-v1' });

    const current = readExpected(goals, 'heater');
    expect(current.entry).toMatchObject({ targetTemperatureC: 23 });
    expect(goals.compareWrite('heater', current, revision(current.entry, 24))).toBe('applied');
    expect(goals.compareRemove('heater', current)).toBe('conflict');
    first.db.close();

    h.settings.getKeys.mockImplementation(() => { throw Error('Legacy settings are unavailable'); });
    h.settings.getKeys.mockClear();
    const restarted = h.open();
    const reopened = requireGoals(restarted.resolve());
    expect(restarted.resolve(NOW + 100).kind).toBe('canonical');
    expect(h.settings.getKeys).not.toHaveBeenCalled();
    const edited = readExpected(reopened, 'heater');
    expect(edited.entry).toMatchObject({ targetTemperatureC: 24 });
    expect(reopened.compareRemove('heater', edited)).toBe('applied');
    expect(reopened.readGoal('heater')).toEqual({ state: 'none' });
  });

  it('re-reads the source inside the WAL-synchronized authority transaction', () => {
    const h = fixture(filepath());
    const boot = h.open();
    const observations: Array<{ inTransaction: boolean; synchronous: unknown }> = [];
    const readSync = () => boot.db.prepare('PRAGMA synchronous').get()?.synchronous;
    h.settings.getKeys.mockImplementation(() => {
      observations.push({ inTransaction: boot.db.inTransaction(), synchronous: readSync() });
      return [];
    });
    expect(boot.resolve().kind).toBe('canonical');
    expect(observations).toEqual([
      { inTransaction: false, synchronous: 1 }, { inTransaction: true, synchronous: 2 },
    ]);
    expect(readSync()).toBe(1);
  });

  it('rolls back both goal rows and the mark when marking authority fails', () => {
    const h = fixture();
    const { db, resolve, readMark } = h.open();
    writeLegacyObjective(h.settings, 'heater', legacy);
    db.exec(`CREATE TRIGGER reject_goal_authority BEFORE INSERT ON meta WHEN NEW.key = '${mark}'
      BEGIN SELECT RAISE(ABORT, 'authority mark failed'); END;`);
    expect(resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    expect(readMark()).toBeUndefined();
    expect(createUserGoalStore(db).read('heater')).toEqual({ kind: 'absent' });
    expect(db.rollbacks()).toBe(1);
  });

  // Until the store is marked, Smart tasks pause rather than run from the old
  // settings: nothing writes that source, so a later boot imports it whole.
  it('pauses Smart tasks while the settings source is unresolved, and imports it on a later boot', () => {
    const h = fixture(filepath());
    const first = h.open();
    writeLegacyObjective(h.settings, 'heater', legacy);
    h.settings.set.mockClear();
    h.settings.getKeys.mockReturnValueOnce([`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}other`]);
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'source_unavailable' });
    expect(first.readMark()).toBeUndefined();
    expect(h.settings.set).not.toHaveBeenCalled();
    expect(h.settings.unset).not.toHaveBeenCalled();
    first.db.close();
    expect(readExpected(requireGoals(h.open().resolve()), 'heater').entry).toMatchObject({ targetTemperatureC: 22 });
  });

  it.each([Number.NaN, -1])('pauses Smart tasks on an unusable clock (%s), and imports on a later boot', (now) => {
    const h = fixture();
    const first = h.open();
    writeLegacyObjective(h.settings, 'heater', legacy);
    h.settings.getKeys.mockClear();
    expect(first.resolve(now)).toMatchObject({ kind: 'unavailable', reason: 'clock_unavailable' });
    expect(first.readMark()).toBeUndefined();
    expect(h.settings.getKeys).not.toHaveBeenCalled();
    expect(readExpected(requireGoals(first.resolve()), 'heater').entry).toMatchObject({ targetTemperatureC: 22 });
  });

  it('does not mark authority when the normalized source changes before commit, and imports on a later boot', () => {
    const h = fixture();
    const first = h.open();
    writeLegacyObjective(h.settings, 'heater', legacy);
    h.settings.set.mockClear();
    h.settings.getKeys.mockReturnValueOnce([`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater`]).mockReturnValueOnce([]);
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'source_changed' });
    expect(first.readMark()).toBeUndefined();
    expect(createUserGoalStore(first.db).read('heater')).toEqual({ kind: 'absent' });
    expect(first.db.rollbacks()).toBe(1);
    expect(h.settings.set).not.toHaveBeenCalled();
    expect(h.settings.unset).not.toHaveBeenCalled();
    expect(readExpected(requireGoals(first.resolve()), 'heater').entry).toMatchObject({ targetTemperatureC: 22 });
  });

  it('refuses authority with an unreadable mark, closed store or missing canonical table', () => {
    const h = fixture();
    const first = h.open();
    expect(resolveUserGoalAuthority(undefined, h.settings, first.preparation, NOW))
      .toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    first.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(mark, 'unrecognized');
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    first.db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('sqlite-v1', mark);
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    expect(first.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'user_goals'").get()).toBeUndefined();
    first.db.close();
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
  });

  it.each(['missing', 'truncated', 'corrupt'])('stays unavailable after a %s canonical database across multiple boots', (damage) => {
    const location = filepath();
    const h = fixture(location);
    const first = h.open();
    writeLegacyObjective(h.settings, 'heater', legacy);
    expect(first.resolve().kind).toBe('canonical');
    first.db.close();
    if (damage === 'missing') fs.rmSync(location);
    else fs.writeFileSync(location, damage === 'corrupt' ? 'corrupt database'.repeat(100) : '');
    for (const _boot of [1, 2]) {
      const replacement = h.open();
      expect(replacement.db.continuity()).toBe('unavailable');
      expect(replacement.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
      expect(replacement.readMark()).toBeUndefined();
      replacement.db.close();
    }
  });

  it.each([true, false])('rejects a valid replacement SQLite file with an unrelated mark=%s', (marked) => {
    const location = filepath();
    const h = fixture(location);
    const first = h.open();
    expect(first.resolve().kind).toBe('canonical');
    first.db.close();

    const unrelated = fixture(filepath()).open();
    if (marked) expect(unrelated.resolve().kind).toBe('canonical');
    unrelated.db.close();
    fs.copyFileSync(unrelated.db.location, location);
    const reopened = h.open();
    expect(reopened.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    expect(reopened.readMark()).toEqual(marked ? { value: 'sqlite-v1' } : undefined);
  });

  it('adopts an intact deployed database whose previous version did not write continuity', () => {
    const location = filepath();
    const h = fixture(location);
    const previousVersion = h.open();
    previousVersion.db.prepare('DELETE FROM meta WHERE key = ?').run(identityKey);
    previousVersion.db.close();
    fs.rmSync(`${location}.continuity`);
    writeLegacyObjective(h.settings, 'heater', legacy);
    const upgrade = h.open();
    expect(upgrade.db.continuity()).toBe('verified');
    expect(requireGoals(upgrade.resolve()).readGoal('heater')).toMatchObject({ state: 'present' });
  });

  it.each(['historical quarantine', 'deployed database and quarantine', 'first quarantine', 'orphaned backup',
    'lost primary with WAL'])(
    'imports Smart tasks in the same run after an upgrade beside a %s', (failure) => {
      const location = filepath();
      const h = fixture(location);
      if (failure === 'deployed database and quarantine') {
        const previousVersion = h.open();
        previousVersion.db.prepare('DELETE FROM meta WHERE key = ?').run(identityKey);
        previousVersion.db.close();
        fs.rmSync(`${location}.continuity`);
        fs.writeFileSync(`${location}.corrupt-old`, 'old quarantine');
      }
      if (failure === 'historical quarantine') fs.writeFileSync(`${location}.corrupt-old`, 'old quarantine');
      if (failure === 'first quarantine') fs.writeFileSync(location, 'corrupt database'.repeat(100));
      if (failure === 'orphaned backup') fs.writeFileSync(`${location}.backup-b`, 'old backup');
      if (failure === 'lost primary with WAL') fs.writeFileSync(`${location}-wal`, '');
      writeLegacyObjective(h.settings, 'heater', legacy);
      const first = h.open();
      expect(first.db.continuity()).toBe('pending');
      expect(fs.readFileSync(`${location}.continuity`, 'utf8')).toMatch(/^pending:/);

      const goals = requireGoals(first.resolve());
      expect(readExpected(goals, 'heater').entry).toMatchObject({ targetTemperatureC: 22 });
      expect(first.db.continuity()).toBe('verified');
      expect(fs.readFileSync(`${location}.continuity`, 'utf8')).not.toMatch(/^pending:/);
      first.db.close();
      h.settings.getKeys.mockClear();
      const restart = h.open();
      expect(restart.db.continuity()).toBe('verified');
      expect(restart.resolve().kind).toBe('canonical');
      expect(h.settings.getKeys).not.toHaveBeenCalled();
    },
  );

  it('pauses Smart tasks while the first continuity record cannot be written, and imports once it can', () => {
    const location = filepath();
    const h = fixture(location);
    fs.mkdirSync(`${location}.continuity.tmp`);
    writeLegacyObjective(h.settings, 'heater', legacy);
    const first = h.open();
    expect(first.db.continuity()).toBe('pending');
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    expect(first.db.continuity()).toBe('pending');
    expect(first.db.rollbacks()).toBe(0);
    expect(first.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'user_goals'").get()).toBeUndefined();
    expect(first.readMark()).toBeUndefined();
    expect(h.settings.getKeys).not.toHaveBeenCalled();
    expect(h.settings.unset).not.toHaveBeenCalled();
    writeLegacyObjective(h.settings, 'heater', { ...legacy, targetTemperatureC: 25 });

    fs.rmdirSync(`${location}.continuity.tmp`);
    const goals = requireGoals(first.resolve());
    expect(readExpected(goals, 'heater').entry).toMatchObject({ targetTemperatureC: 25 });
    first.db.close();
    h.settings.getKeys.mockClear();
    expect(h.open().resolve().kind).toBe('canonical');
    expect(h.settings.getKeys).not.toHaveBeenCalled();
  });

  it.each([true, false])('resumes a pending first sidecar with SQLite identity present=%s', (inserted) => {
    const location = filepath();
    const h = fixture(location);
    const first = h.open();
    const uuid = fs.readFileSync(`${location}.continuity`, 'utf8');
    if (!inserted) first.db.prepare('DELETE FROM meta WHERE key = ?').run(identityKey);
    first.db.close();
    fs.writeFileSync(`${location}.continuity`, `pending:${uuid}`);
    const retry = h.open();
    expect(retry.resolve().kind).toBe('canonical');
    expect(fs.readFileSync(`${location}.continuity`, 'utf8')).toBe(uuid);
  });

  it('stays unavailable when a mark is observed after the initial pending read', () => {
    const location = filepath();
    const h = fixture(location);
    fs.mkdirSync(`${location}.continuity.tmp`);
    const first = h.open();
    first.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(mark, 'sqlite-v1');
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    first.db.close();
    expect(first.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
  });

  it.each(['missing', 'different pending identity'])(
    'refuses a %s sidecar beside an established, unmarked database', (damage) => {
      const location = filepath();
      const h = fixture(location);
      const first = h.open();
      expect(first.readMark()).toBeUndefined();
      first.db.close();
      const marker = `${location}.continuity`;
      if (damage === 'missing') fs.rmSync(marker);
      else fs.writeFileSync(marker, 'pending:12345678-1234-4234-8234-123456789abc');
      for (const _boot of [1, 2]) {
        const retry = h.open();
        expect(retry.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
        retry.db.close();
      }
      expect(h.settings.getKeys).not.toHaveBeenCalled();
    },
  );

  it.each(['missing', 'invalid', 'pending', 'lost primary with backup'])(
    'never reimports settings after canonical sidecar damage (%s)', (damage) => {
      const location = filepath();
      const h = fixture(location);
      const first = h.open();
      expect(first.resolve().kind).toBe('canonical');
      if (damage === 'lost primary with backup') expect(backupUserdataIfDue(location)).toBeUndefined();
      first.db.close();
      const marker = `${location}.continuity`;
      const uuid = fs.readFileSync(marker, 'utf8');
      if (damage === 'lost primary with backup') fs.rmSync(location);
      if (damage === 'pending') fs.writeFileSync(marker, `pending:${uuid}`);
      else if (damage === 'invalid') fs.writeFileSync(marker, 'bad identity');
      else fs.rmSync(marker);

      h.settings.getKeys.mockClear();
      for (const _boot of [1, 2]) {
        const retry = h.open();
        expect(retry.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
        retry.db.close();
      }
      expect(h.settings.getKeys).not.toHaveBeenCalled();
    },
  );

  it('does not recreate a lost database when recording its replacement fails', () => {
    const location = filepath();
    const h = fixture(location);
    const first = h.open();
    expect(first.resolve().kind).toBe('canonical');
    first.db.close();
    fs.rmSync(location);
    fs.mkdirSync(`${location}.continuity.tmp`);
    expect(() => h.open()).toThrow();
    expect(fs.existsSync(location)).toBe(false);
    fs.rmdirSync(`${location}.continuity.tmp`);
    expect(h.open().resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
  });

  it('opens a healthy database while its continuity marker is unreadable and retries authority', () => {
    const location = filepath();
    const h = fixture(location);
    const first = h.open();
    writeLegacyObjective(h.settings, 'heater', legacy);
    expect(first.resolve().kind).toBe('canonical');
    first.db.exec('CREATE TABLE other_state (value INTEGER); INSERT INTO other_state VALUES (42)');
    first.db.close();

    const marker = `${location}.continuity`;
    const savedMarker = fs.readFileSync(marker);
    fs.rmSync(marker);
    fs.mkdirSync(marker);
    h.settings.getKeys.mockClear();

    const reopened = h.open();
    expect(reopened.db.prepare('SELECT value FROM other_state').get()).toEqual({ value: 42 });
    expect(reopened.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    expect(h.settings.getKeys).not.toHaveBeenCalled();

    fs.rmdirSync(marker);
    fs.writeFileSync(marker, savedMarker);
    expect(requireGoals(reopened.resolve()).readGoal('heater').state).toBe('present');
    expect(h.settings.getKeys).not.toHaveBeenCalled();
  });

  it('does not initialize an empty primary while its continuity marker is unreadable', () => {
    const location = filepath();
    fs.writeFileSync(location, '');
    fs.mkdirSync(`${location}.continuity`);

    expect(() => openUserdataDatabase(location)).toThrow('uninitialized userdata database');
    expect(fs.statSync(location).size).toBe(0);
  });
});

describe('canonical user goal compare-and-write', () => {
  it('preserves the import receipt through compatible revisions and drops it on replacement', () => {
    const h = fixture();
    const boot = h.open();
    writeLegacyObjective(h.settings, 'heater', legacy);
    const goals = requireGoals(boot.resolve());
    const current = readExpected(goals, 'heater');
    const edit = revision(current.entry, 23);
    expect(goals.compareWrite('heater', current, edit)).toBe('applied');
    const record = createUserGoalStore(boot.db).read('heater');
    expect(record).toMatchObject({ kind: 'present', value: { kind: 'native', entry: edit, carriedImport: {
      entry: current.entry, receipt: { kind: 'migration', firstImportedAtMs: NOW },
    } } });
    expect(goals.compareWrite('heater', current, revision(current.entry, 24))).toBe('conflict');
    const edited = readExpected(goals, 'heater');
    const replacement: StoredObjectiveEntry = {
      ...legacy, goalIdentity: { version: 1, id: 'replacement', revision: 1, startsAtMs: NOW + 100 },
    };
    expect(goals.compareWrite('heater', edited, replacement)).toBe('applied');
    expect(createUserGoalStore(boot.db).read('heater')).toEqual({
      kind: 'present', value: { version: 1, kind: 'native', deviceId: 'heater', entry: replacement },
    });
    expect(goals.compareRemove('heater', edited)).toBe('conflict');
    expect(goals.compareWrite('heater', { state: 'none' }, replacement)).toBe('conflict');
  });

  it('disarms an elapsed unstamped import and refuses to mint an invalid legacy window', () => {
    const h = fixture();
    const boot = h.open();
    writeLegacyObjective(h.settings, 'heater', { ...legacy, deadlineAtMs: NOW - 1, rescue: { exemptFromBudget: 'always' } });
    const goals = requireGoals(boot.resolve());
    const current = readExpected(goals, 'heater');
    expect(current.entry.goalIdentity).toBeUndefined();
    expect(goals.compareWrite('heater', current, { ...current.entry, enabled: false })).toBe('applied');
    expect(goals.readRoster()).toMatchObject({ status: 'resolved', settings: { objectivesByDeviceId: {
      heater: { enabled: false, rescue: { exemptFromBudget: 'always' } },
    } } });
    expect(goals.compareWrite('other', { state: 'none' }, legacy)).toBe('invalid');
  });

  it('preserves a malformed row while allowing known sibling writes', () => {
    const h = fixture();
    const boot = h.open();
    const goals = requireGoals(boot.resolve());
    boot.db.prepare('INSERT INTO user_goals (device_id, value_json) VALUES (?, ?)').run('heater', '{');
    const newEntry: StoredObjectiveEntry = {
      ...legacy, goalIdentity: { version: 1, id: 'new', revision: 1, startsAtMs: NOW },
    };
    expect(goals.readGoal('heater')).toEqual({ state: 'unavailable' });
    expect(goals.readRoster()).toEqual({ status: 'unavailable' });
    expect(goals.compareWrite('heater', { state: 'none' }, newEntry)).toBe('unavailable');
    expect(goals.compareRemove('heater', { state: 'none' })).toBe('unavailable');
    expect(goals.compareWrite('other', { state: 'none' }, newEntry)).toBe('applied');
    expect(goals.readGoal('other')).toEqual({ state: 'present', entry: newEntry });
  });

  it('refuses legacy resurrection when a missing mark conflicts with a native row', () => {
    const h = fixture();
    const boot = h.open();
    const goals = requireGoals(boot.resolve());
    const entry: StoredObjectiveEntry = {
      ...legacy, goalIdentity: { version: 1, id: 'new', revision: 1, startsAtMs: NOW },
    };
    expect(goals.compareWrite('heater', { state: 'none' }, entry)).toBe('applied');
    boot.db.prepare('DELETE FROM meta WHERE key = ?').run(mark);
    expect(boot.resolve()).toMatchObject({ kind: 'unavailable', reason: 'store_unavailable' });
    expect(goals.readGoal('heater')).toEqual({ state: 'present', entry });
  });
});
