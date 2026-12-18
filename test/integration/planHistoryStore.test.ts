import { createPlanHistoryStore, importLegacyPlanHistory } from '../../lib/objectives/deferredObjectives/planHistoryStore';
import { normalizeDeferredObjectivePlanHistory } from '../../lib/objectives/deferredObjectives/planHistorySettings';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import {
  DEFERRED_OBJECTIVE_PLAN_HISTORY_INITIALIZED,
  DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING,
  DEFERRED_OBJECTIVE_PLAN_HISTORY_V4_SETTING,
} from '../../lib/utils/settingsKeys';
import type { DeferredObjectivePlanHistoryEntry } from '../../packages/contracts/src/deferredObjectivePlanHistory';
import type {
  PersistedMeteredDeliveryState,
} from '../../lib/objectives/deferredObjectives/planHistoryMeteredState';
import { MockSettings } from '../mocks/homey';
import { DeferredObjectivePlanHistoryRecorder } from '../../lib/objectives/deferredObjectives/planHistory';
import { createPlanHistoryPersistence } from '../../lib/objectives/deferredObjectives/planHistoryPersistence';
import { createTaskDeliveryStore } from '../../lib/objectives/deferredObjectives/taskDeliveryStore';
import { restoreDeliveryEvidence } from '../../lib/objectives/deferredObjectives/taskDeliveryTracker';
import type { TaskDeliveryEvidence } from '../../packages/contracts/src/taskDelivery';
import { inertPlanHistoryDeps } from '../helpers/deferredObjectiveWiringFixtures';
import { objectiveRosterFor } from '../utils/objectiveRoster';
import { testLogger } from '../utils/testLogger';
import { resolvePlanPriceCostDisplay } from '../../packages/shared-domain/src/planPriceWidgetCopy';

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, store: createPlanHistoryStore(db) };
};

const entry = (id: string, finalizedAtMs: number): DeferredObjectivePlanHistoryEntry => ({
  id,
  deviceId: 'dev',
  deviceName: 'Water Heater',
  objectiveKind: 'temperature',
  targetTemperatureC: 65,
  targetPercent: null,
  deadlineAtMs: finalizedAtMs,
  startedAtMs: finalizedAtMs - 3_600_000,
  finalizedAtMs,
  startProgressC: 50,
  startProgressPercent: null,
  finalProgressC: 65,
  finalProgressPercent: null,
  initialEnergyNeededKWh: 22.5,
  outcome: 'met',
  metAtMs: finalizedAtMs - 1,
  usedDeadlineReserve: false,
  observedIntervals: [{ fromMs: finalizedAtMs - 3_600_000, toMs: finalizedAtMs }],
  discoveredFrom: 'observation',
  originalPlan: null,
  finalPlan: null,
});

/** A v5 snapshot of the given entries, as the recorder would hand it in. */
const v5 = (...entries: DeferredObjectivePlanHistoryEntry[]) => normalizeDeferredObjectivePlanHistory({ version: 5, entries });

const totalChanges = (db: ReturnType<typeof open>['db']): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

describe('planHistoryStore', () => {
  it('round-trips and removes in-progress metered delivery independently of finalized history', () => {
    const { db, store } = open();
    const state: PersistedMeteredDeliveryState = {
      version: 1,
      deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
      // A run still learning (undelivered, with a trusted start) round-trips
      // as learning with its anchor, not frozen as unknown.
      commitment: { kind: 'learning', startProgressValue: 50 },
      deviceId: 'dev',
      deadlineAtMs: 10_000,
      startedAtMs: 1_000,
      startProgressValue: 50,
      deliveredKWh: 0,
      totalCost: 0,
      costDisplay: { unit: 'kr', divisor: 100 },
      deliveryPriceComplete: true,
      hourlyContributions: [{ atMs: 0, endsAtMs: (0) + 3_600_000, deliveredKWh: 0, priceValue: 0.4, tone: 'cheap' }],
      // Hours whose start the run saw, zero bookings included, round-trip as saved.
      hourStartBookings: [{ atMs: 0, endsAtMs: (0) + 3_600_000, bookedKWh: 2 }, { atMs: 3_600_000, endsAtMs: (3_600_000) + 3_600_000, bookedKWh: 0 }],
    };

    expect(store.readMeteredDelivery()).toEqual([]);
    store.writeMeteredDelivery([state]);
    expect(store.readMeteredDelivery()).toEqual([state]);
    const row = db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_metered_delivery').get() as { n: number };
    expect(row.n).toBe(1);
    const scoped = ['one', 'two'].map((goalId) => ({
      ...state, run: { goalId, historyRunId: goalId, objectiveKind: 'temperature' as const, targetValue: 65 },
    }));
    store.writeMeteredDelivery(scoped);
    expect(createPlanHistoryStore(db).readMeteredDelivery()).toEqual(expect.arrayContaining(scoped));
    store.writeMeteredDelivery([]);
    expect(store.readMeteredDelivery()).toEqual([]);
  });

  it('preserves legacy delivery with an explicitly unknown original commitment', () => {
    const { db, store } = open();
    const legacy = {
      deviceId: 'dev', deadlineAtMs: 10_000, startedAtMs: 1_000,
      deliveredKWh: 6, totalCost: 0, costDisplay: null,
      deliveryPriceComplete: false, hourlyContributions: [],
    };
    db.prepare('INSERT INTO deferred_objective_metered_delivery (run_key, state_json) VALUES (?, ?)')
      .run('dev|10000', JSON.stringify(legacy));
    expect(store.readMeteredDelivery()).toEqual([{
      ...legacy,
      version: 1,
      commitment: { kind: 'unknown' },
      deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
      // A row saved before these fields existed: no trusted start, no
      // hour-start bookings captured.
      startProgressValue: null,
      hourStartBookings: [],
    }]);
  });

  it('restores delivered energy and cost when the price source has no currency label', () => {
    const { db, store } = open();
    const { costUnit, costDivisor } = resolvePlanPriceCostDisplay({ priceScheme: 'flow', priceUnit: 'price units' });
    expect(costUnit).toBe('');
    const state: PersistedMeteredDeliveryState = {
      version: 1,
      deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
      commitment: { kind: 'known', kwh: 4 },
      deviceId: 'dev', deadlineAtMs: 7_200_000, startedAtMs: 0, startProgressValue: 0,
      deliveredKWh: 2, totalCost: 0.5,
      costDisplay: { unit: costUnit, divisor: costDivisor }, deliveryPriceComplete: true,
      hourlyContributions: [{ atMs: 0, endsAtMs: 3_600_000, deliveredKWh: 2, priceValue: 0.25, tone: 'cheap' }],
      hourStartBookings: [],
    };

    store.writeMeteredDelivery([state]);
    expect(createPlanHistoryStore(db).readMeteredDelivery()).toEqual([state]);
  });

  it('quarantines an in-progress row whose hour-start bookings are malformed', () => {
    const { db, store } = open();
    const row = {
      deliveryEvidence: { explanation: { kind: 'legacy_unrecorded' }, nonDelivery: { kind: 'none' } },
      commitment: { kind: 'unknown' }, deviceId: 'dev', deadlineAtMs: 10_000, startedAtMs: 1_000,
      deliveredKWh: 0, totalCost: 0, costDisplay: null, deliveryPriceComplete: true, hourlyContributions: [],
      hourStartBookings: [{ atMs: 0, endsAtMs: (0) + 3_600_000, bookedKWh: -1 }],
    };
    db.prepare('INSERT INTO deferred_objective_metered_delivery (run_key, state_json) VALUES (?, ?)')
      .run('dev|10000', JSON.stringify(row));
    expect(store.readMeteredDelivery()).toEqual([]);
  });

  it('answers null while empty, and round-trips a history one row per entry, oldest first', () => {
    const { db, store } = open();
    expect(store.read()).toBeNull();
    const history = v5(entry('b', 2_000), entry('a', 1_000));
    store.write(history);
    expect(store.read()).toEqual({ version: 7, entries: [history.entries[1], history.entries[0]] });
    expect((db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_plan_history').get() as { n: number }).n).toBe(2);
  });

  // The point of the move: finalizing a run writes that run and the one the
  // cap retired, not the other twenty-nine.
  it('writes only the rows that changed, and deletes the ones that went', () => {
    const { db, store } = open();
    store.write(v5(entry('a', 1_000), entry('b', 2_000)));
    const changes = totalChanges(db);
    store.write(v5(entry('b', 2_000), entry('c', 3_000)));
    expect(totalChanges(db) - changes).toBe(2);
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['b', 'c']);
    store.write(v5(entry('b', 2_000), entry('c', 3_000)));
    expect(totalChanges(db) - changes).toBe(2);
  });

  it('diffs the first write of a fresh store against the rows on disk', () => {
    const { db, store } = open();
    store.write(v5(entry('a', 1_000), entry('b', 2_000)));
    const blind = createPlanHistoryStore(db);
    blind.write(v5(entry('b', 2_000)));
    expect(blind.read()?.entries.map((e) => e.id)).toEqual(['b']);
  });

  // Rows re-entering from disk pass the recorder's strict parser; one that
  // does not parse, or fails it, is quarantined — deleted, not lingering to
  // be re-logged every boot — and never costs the rows around it.
  it('quarantines a row that does not parse or fails the strict parser, and keeps the rest', () => {
    const { db, store } = open();
    store.write(v5(entry('a', 1_000), entry('b', 2_000), entry('c', 3_000)));
    db.prepare('UPDATE deferred_objective_plan_history SET entry_json = ? WHERE id = ?').run('{not json', 'a');
    db.prepare('UPDATE deferred_objective_plan_history SET entry_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...entry('c', 3_000), finalizedAtMs: 'soon' }), 'c');
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['b']);
    expect((db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_plan_history').get() as { n: number }).n).toBe(1);
  });

  // A row whose key columns disagree with its own entry is not the entry the
  // store wrote: quarantined like a malformed one.
  it('quarantines a row whose id or finalisation disagrees with its entry', () => {
    const { db, store } = open();
    store.write(v5(entry('a', 1_000), entry('b', 2_000), entry('c', 3_000)));
    db.prepare('UPDATE deferred_objective_plan_history SET entry_json = ? WHERE id = ?').run(JSON.stringify(entry('zz', 1_000)), 'a');
    db.prepare('UPDATE deferred_objective_plan_history SET finalized_at_ms = ? WHERE id = ?').run(9_000, 'c');
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['b']);
  });
});

describe('delivery evidence in an older in-progress row', () => {
  it('stays in the row for the delivery tracker import when history saves at boot first', () => {
    const { db, store } = open();
    const evidence: TaskDeliveryEvidence = {
      explanation: {
        kind: 'recorded', primary: { kind: 'blocked', cause: 'device_not_accepting' },
        contributors: ['device_not_accepting'], intervals: [{ fromMs: 1_000, toMs: 2_000, cause: 'device_not_accepting' }],
      },
      nonDelivery: { kind: 'confirmed', sinceMs: 1_000 },
    };
    store.writeMeteredDelivery([{
      version: 1, deliveryEvidence: evidence, commitment: { kind: 'unknown' },
      deviceId: 'dev', deadlineAtMs: 100_000, startedAtMs: 1_000, startProgressValue: null,
      deliveredKWh: 1, totalCost: 0, costDisplay: null, deliveryPriceComplete: true,
      hourlyContributions: [], hourStartBookings: [],
    }]);
    // An offline deadline is backfilled and saved while the recorder is built,
    // before the delivery tracker first reads its store.
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      ...createPlanHistoryPersistence(createPlanHistoryStore(db), testLogger),
      offlineRecovery: {
        watermarkStore: { read: () => ({ kind: 'present', atMs: 2_000 }), write: () => true },
        readFreshRoster: () => ({ status: 'resolved', settings: objectiveRosterFor({ objectivesByDeviceId: {
          dev: { kind: 'energy', enabled: true, deadlineAtMs: 100_000, enforcement: 'soft', targetEnergyKWh: 4 },
          other: { kind: 'temperature', enabled: true, deadlineAtMs: 5_000, enforcement: 'soft', targetTemperatureC: 65 },
        } }) }),
        bootAtMs: 10_000,
      },
    });
    expect(recorder.isDirty()).toBe(false);
    expect(createPlanHistoryStore(db).read()?.entries).toHaveLength(1);
    // Saved as restored at boot: the stop is no longer confirmed.
    const restored = restoreDeliveryEvidence(evidence);
    expect(createPlanHistoryStore(db).readMeteredDelivery()[0]?.deliveryEvidence).toEqual(restored);
    expect(createTaskDeliveryStore(db).read())
      .toEqual([expect.objectContaining({ deviceId: 'dev', evidence: restored })]);
  });
});

describe('importLegacyPlanHistory', () => {
  const rig = () => {
    const settings = new MockSettings();
    settings.set('boot_migrations_v2_unusable_stepped_config_repaired', true);
    return { settings, ...open() };
  };

  it('imports the v5 key, then the older v4 key under it, and retires both with the marker', () => {
    const { settings, store } = rig();
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING, { version: 5, entries: [entry('a', 1_000), entry('b', 2_000)] });
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_V4_SETTING, { version: 4, entries: [entry('a', 1_000), entry('older', 500)] });
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_INITIALIZED, true);
    importLegacyPlanHistory(settings, store);
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['older', 'a', 'b']);
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toBeNull();
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_V4_SETTING)).toBeNull();
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_INITIALIZED)).toBeNull();
    // A second boot has nothing left to do, and reads nothing: an install
    // that has imported (or never had the keys) is not a deferral every boot.
    const get = vi.spyOn(settings, 'get');
    importLegacyPlanHistory(settings, store);
    expect(get).not.toHaveBeenCalled();
    expect(store.read()?.entries).toHaveLength(3);
  });

  // The strict parser refuses a whole envelope for one bad entry, which is
  // right for the recorder and wrong for an upgrade: 165 kB would stay in
  // settings forever. The import drops the entries the normaliser refuses.
  it('salvages a blob with a bad entry, dropping only that entry', () => {
    const { settings, store } = rig();
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_V4_SETTING, {
      version: 4, entries: [entry('a', 1_000), { ...entry('bad', 2_000), finalizedAtMs: 'soon' }, entry('c', 3_000)],
    });
    importLegacyPlanHistory(settings, store);
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['a', 'c']);
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_V4_SETTING)).toBeNull();
  });

  it('keeps the recorder\'s rolling cap after merging both keys: the newest entries survive', () => {
    const { settings, store } = rig();
    const stored = Array.from({ length: 30 }, (_, i) => entry(`s${i}`, 100_000 + i * 1_000));
    store.write(v5(...stored));
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_V4_SETTING, {
      version: 4, entries: [entry('old', 1_000), entry('newest', 999_000)],
    });
    importLegacyPlanHistory(settings, store);
    const ids = store.read()?.entries.map((e) => e.id) ?? [];
    expect(ids).toHaveLength(30);
    expect(ids).not.toContain('old');
    expect(ids).not.toContain('s0');
    expect(ids[ids.length - 1]).toBe('newest');
  });

  // A boot whose import deferred still lets the recorder persist finalized
  // runs; the next boot's import keeps both, the store's entries winning.
  it('imports the blob under what the store already holds', () => {
    const { settings, store } = rig();
    const newer = { ...entry('a', 1_000), outcome: 'missed' as const };
    store.write(v5(newer, entry('c', 3_000)));
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING, { version: 5, entries: [entry('a', 1_000), entry('b', 2_000)] });
    importLegacyPlanHistory(settings, store);
    const merged = store.read()?.entries ?? [];
    expect(merged.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(merged[0]?.outcome).toBe('missed');
  });

  // One transient must never cost the history: a suspect read, a value with
  // no history envelope in it, or a store that cannot answer leaves the keys
  // and the marker where they are for the next boot.
  it('defers on a suspect read, a value with no history in it, or a store that cannot answer', () => {
    const { settings, store } = rig();
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING, 'garbage');
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_INITIALIZED, true);
    importLegacyPlanHistory(settings, store);
    expect(store.read()).toBeNull();
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toBe('garbage');
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_INITIALIZED)).toBe(true);
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING, { version: 5, entries: [entry('a', 1_000)] });
    const write = vi.spyOn(store, 'writeLegacyImport').mockImplementation(() => { throw new Error('disk full'); });
    importLegacyPlanHistory(settings, store);
    expect(store.read()).toBeNull();
    write.mockRestore();
    const originalGet = settings.get.bind(settings);
    const get = vi.spyOn(settings, 'get').mockImplementation((key) => (key === DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING ? undefined : originalGet(key)));
    importLegacyPlanHistory(settings, store);
    get.mockRestore();
    expect(store.read()).toBeNull();
    expect(originalGet(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toEqual({ version: 5, entries: [entry('a', 1_000)] });
    importLegacyPlanHistory(settings, store);
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['a']);
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toBeNull();
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_INITIALIZED)).toBeNull();
  });

  // Runs finalized in one recorder tick share a finalisation time, and the
  // cap drops the first of such a tie. Merging the blob again on the next boot
  // would sort the dropped entry after the kept one and keep it instead; the
  // import's mark retires the key.
  it('retires the key of an import whose unset threw, so an entry the cap retired stays retired', () => {
    const { settings, store } = rig();
    const legacy = [entry('a', 1_000), entry('b', 1_000), ...Array.from({ length: 28 }, (_, i) => entry(`s${i}`, 2_000 + i))];
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING, { version: 5, entries: legacy });
    const unset = vi.spyOn(settings, 'unset').mockImplementationOnce(() => { throw new Error('sdk unavailable'); });
    importLegacyPlanHistory(settings, store);
    unset.mockRestore();
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toEqual({ version: 5, entries: legacy });
    // The recorder finalizes a run, and its cap drops the oldest entry: 'a'.
    const imported = store.read();
    if (imported === null) throw new Error('the import wrote nothing');
    const capped = { ...imported, entries: [...imported.entries, ...v5(entry('new', 9_000)).entries].slice(1) };
    expect(capped.entries.map((e) => e.id)).not.toContain('a');
    store.write(capped);

    importLegacyPlanHistory(settings, store);
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toBeNull();
    expect(store.read()?.entries.map((e) => e.id)).toEqual(capped.entries.map((e) => e.id));
  });

  // The mark retires the key for good, so it must never land without the rows.
  it('commits the import mark with the rows, or neither', () => {
    const { settings, db, store } = rig();
    const legacy = { version: 5, entries: [entry('a', 1_000), entry('b', 2_000)] };
    settings.set(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING, legacy);
    db.exec("CREATE TRIGGER refuse_mark BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    importLegacyPlanHistory(settings, store);
    expect(createPlanHistoryStore(db).read()).toBeNull();
    expect(store.hasImportedLegacy(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toBe(false);
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toEqual(legacy);

    db.exec('DROP TRIGGER refuse_mark');
    importLegacyPlanHistory(settings, store);
    expect(createPlanHistoryStore(db).read()?.entries.map((e) => e.id)).toEqual(['a', 'b']);
    expect(store.hasImportedLegacy(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toBe(true);
    expect(settings.get(DEFERRED_OBJECTIVE_PLAN_HISTORY_SETTING)).toBeNull();
  });
});

describe('planHistoryStore interval schema', () => {
  const insertRow = (db: ReturnType<typeof open>['db'], id: string, value: unknown): void => {
    db.prepare('INSERT INTO deferred_objective_plan_history (id, finalized_at_ms, entry_json) VALUES (?, ?, ?)')
      .run(id, 7_200_000, JSON.stringify(value));
  };
  const storedJson = (db: ReturnType<typeof open>['db'], id: string) => (
    db.prepare('SELECT entry_json FROM deferred_objective_plan_history WHERE id = ?').get(id)?.entry_json
  );

  it.each([3, 4, 5, 6])('upgrades a version %i envelope once and keeps the resulting diff base', (version) => {
    const { db, store } = open();
    const split = entry('old', 7_200_000);
    const { deliveryExplanation: _omitted, ...compact } = v5(split).entries[0]!;
    const old = {
      ...(version < 5 ? split : compact),
      ...(version === 6 ? { deliveryExplanation: {
        kind: 'recorded', primary: { kind: 'clear' }, contributors: [], intervals: [],
      } } : {}),
      hourStartBookings: [{ atMs: 3_600_000, bookedKWh: 1 }],
      totalCost: -2,
    };
    insertRow(db, split.id, { version, entries: [old] });
    const before = totalChanges(db);
    const current = store.read()!;
    expect(current).toMatchObject({
      version: 7,
      entries: [{
        id: split.id, targetValue: 65, totalCost: -2,
        deliveryExplanation: { kind: version === 6 ? 'recorded' : 'legacy_unrecorded' },
        hourStartBookings: [{ atMs: 3_600_000, endsAtMs: 7_200_000, bookedKWh: 1 }],
      }],
    });
    expect(storedJson(db, split.id)).toBe(JSON.stringify(current));
    store.write(current);
    expect(createPlanHistoryStore(db).read()).toEqual(current);
    expect(totalChanges(db) - before).toBe(1);
  });

  it('rolls back earlier upgrades on an I/O failure and retries them on the next read', () => {
    const { db, store } = open();
    const first = { version: 4, entries: [entry('a', 7_200_000)] };
    insertRow(db, 'a', first);
    const second = v5(entry('b', 7_200_000)).entries[0]!;
    insertRow(db, 'b', second);
    db.exec("CREATE TRIGGER refuse_b BEFORE UPDATE ON deferred_objective_plan_history WHEN NEW.id = 'b' "
      + "BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => store.read()).toThrow('disk full');
    expect(storedJson(db, 'a')).toBe(JSON.stringify(first));
    expect(storedJson(db, 'b')).toBe(JSON.stringify(second));
    db.exec('DROP TRIGGER refuse_b');
    const before = totalChanges(db);
    expect(store.read()?.entries.map((record) => record.id)).toEqual(['a', 'b']);
    expect(totalChanges(db) - before).toBe(2);
  });

  it('quarantines invalid rows before upgrading and preserves valid siblings', () => {
    const { db, store } = open();
    const record = (id: string) => v5(entry(id, 7_200_000)).entries[0]!;
    for (const version of [6, 7]) {
      const id = 'no-evidence-' + String(version);
      const { deliveryExplanation: _omitted, ...incomplete } = record(id);
      insertRow(db, id, { version, entries: [incomplete] });
    }
    insertRow(db, 'wrong-id', { version: 4, entries: [entry('other', 7_200_000)] });
    insertRow(db, 'bad-origin', { version: 6, entries: [{ ...record('bad-origin'), preparation: {} }] });
    insertRow(db, 'multiple', { version: 5, entries: [record('multiple'), record('other')] });
    insertRow(db, 'mismatch', record('other'));
    insertRow(db, 'bad-time', { ...record('bad-time'), finalizedAtMs: 42 });
    insertRow(db, 'bad-value', 'corrupt');
    insertRow(db, 'bare', record('bare'));
    insertRow(db, 'current', { version: 7, entries: [record('current')] });
    insertRow(db, 'good', { version: 6, entries: [record('good')] });
    const before = totalChanges(db);
    const valid = [record('bare'), record('current'), record('good')];
    expect(store.read()?.entries).toEqual(valid);
    expect(createPlanHistoryStore(db).read()?.entries).toEqual(valid);
    // Eight invalid rows removed and two legacy siblings upgraded once.
    expect(totalChanges(db) - before).toBe(10);
  });

  it('reloads native quarters from a versioned row without applying hourly migration', () => {
    const { db, store } = open();
    const snapshot = v5(entry('quarter', 7_200_000));
    const current = {
      ...snapshot.entries[0]!,
      totalCost: 1.25,
      hourlyContributions: [{
        atMs: 3_600_000, endsAtMs: 4_500_000, deliveredKWh: 0.5, priceValue: 2.5, tone: 'normal' as const,
      }],
      hourStartBookings: [{ atMs: 3_600_000, endsAtMs: 4_500_000, bookedKWh: 0.5 }],
      originalPlan: {
        hours: [{ startsAtMs: 3_600_000, endsAtMs: 4_500_000, plannedKWh: 0.5 }],
        energyNeededKWh: 0.5, planStatus: 'on_track' as const, revisedAtMs: 3_600_000,
      },
    };
    store.write({ version: 7, entries: [current] });
    const before = totalChanges(db);
    expect(createPlanHistoryStore(db).read()).toEqual({ version: 7, entries: [current] });
    expect(totalChanges(db)).toBe(before);
  });

  it('upgrades an unversioned row once and preserves its recorded hourly cost', () => {
    const { db, store } = open();
    const legacy = {
      ...v5(entry('legacy-hour', 7_200_000)).entries[0]!,
      totalCost: -2,
      hourlyContributions: [{ atMs: 3_600_000, deliveredKWh: 1, priceValue: -2, tone: 'cheap' }],
      hourStartBookings: [{ atMs: 3_600_000, bookedKWh: 1 }],
    };
    insertRow(db, legacy.id, legacy);
    const before = totalChanges(db);
    const snapshot = store.read()!;
    expect(snapshot.entries[0]).toMatchObject({
      totalCost: -2,
      hourlyContributions: [{ atMs: 3_600_000, endsAtMs: 7_200_000 }],
      hourStartBookings: [{ atMs: 3_600_000, endsAtMs: 7_200_000 }],
    });
    expect(storedJson(db, legacy.id)).toBe(JSON.stringify(snapshot));
    store.write(snapshot);
    expect(createPlanHistoryStore(db).read()).toEqual(snapshot);
    expect(totalChanges(db) - before).toBe(1);
  });
});
