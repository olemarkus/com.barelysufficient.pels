import { createPlanHistoryStore } from '../../lib/objectives/deferredObjectives/planHistoryStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { compactPlanHistoryRow } from '../utils/planHistoryFixtures';
import type {
  DeferredObjectivePlanHistoryRecord, DeferredObjectivePlanHistoryV7,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import type {
  PersistedMeteredDeliveryState,
} from '../../lib/objectives/deferredObjectives/planHistoryMeteredState';
import { resolvePlanPriceCostDisplay } from '../../packages/shared-domain/src/planPriceWidgetCopy';

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, store: createPlanHistoryStore(db) };
};

const entry = (id: string, finalizedAtMs: number): DeferredObjectivePlanHistoryRecord => compactPlanHistoryRow({
  id,
  deadlineAtMs: finalizedAtMs,
  startedAtMs: finalizedAtMs - 3_600_000,
  finalizedAtMs,
  metAtMs: finalizedAtMs - 1,
  observedIntervals: [{ fromMs: finalizedAtMs - 3_600_000, toMs: finalizedAtMs }],
});

/** A snapshot of the given entries, as the recorder would hand it in. */
const historyOf = (...entries: DeferredObjectivePlanHistoryRecord[]): DeferredObjectivePlanHistoryV7 => ({ version: 7, entries });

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
    const history = historyOf(entry('b', 2_000), entry('a', 1_000));
    store.write(history);
    expect(store.read()).toEqual({ version: 7, entries: [history.entries[1], history.entries[0]] });
    expect((db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_plan_history').get() as { n: number }).n).toBe(2);
  });

  it('keeps a row an older build saved with the retired initialEnergyNeededKWh', () => {
    const { db, store } = open();
    const history = historyOf(entry('a', 1_000));
    store.write(history);
    const saved = JSON.parse(
      (db.prepare('SELECT entry_json FROM deferred_objective_plan_history WHERE id = ?').get('a') as { entry_json: string })
        .entry_json,
    ) as { entries: Record<string, unknown>[] };
    saved.entries[0]!.initialEnergyNeededKWh = 22.5;
    db.prepare('UPDATE deferred_objective_plan_history SET entry_json = ? WHERE id = ?').run(JSON.stringify(saved), 'a');
    expect(createPlanHistoryStore(db).read()).toEqual({ version: 7, entries: history.entries });
    expect((db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_plan_history').get() as { n: number }).n).toBe(1);
  });

  // The point of the move: finalizing a run writes that run and the one the
  // cap retired, not the other twenty-nine.
  it('writes only the rows that changed, and deletes the ones that went', () => {
    const { db, store } = open();
    store.write(historyOf(entry('a', 1_000), entry('b', 2_000)));
    const changes = totalChanges(db);
    store.write(historyOf(entry('b', 2_000), entry('c', 3_000)));
    expect(totalChanges(db) - changes).toBe(2);
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['b', 'c']);
    store.write(historyOf(entry('b', 2_000), entry('c', 3_000)));
    expect(totalChanges(db) - changes).toBe(2);
  });

  it('diffs the first write of a fresh store against the rows on disk', () => {
    const { db, store } = open();
    store.write(historyOf(entry('a', 1_000), entry('b', 2_000)));
    const blind = createPlanHistoryStore(db);
    blind.write(historyOf(entry('b', 2_000)));
    expect(blind.read()?.entries.map((e) => e.id)).toEqual(['b']);
  });

  // Rows re-entering from disk pass the recorder's strict parser; one that
  // does not parse, or fails it, is quarantined — deleted, not lingering to
  // be re-logged every boot — and never costs the rows around it.
  it('quarantines a row that does not parse or fails the strict parser, and keeps the rest', () => {
    const { db, store } = open();
    store.write(historyOf(entry('a', 1_000), entry('b', 2_000), entry('c', 3_000)));
    db.prepare('UPDATE deferred_objective_plan_history SET entry_json = ? WHERE id = ?').run('{not json', 'a');
    db.prepare('UPDATE deferred_objective_plan_history SET entry_json = ? WHERE id = ?')
      .run(JSON.stringify({ version: 7, entries: [{ ...entry('c', 3_000), finalizedAtMs: 'soon' }] }), 'c');
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['b']);
    expect((db.prepare('SELECT COUNT(*) AS n FROM deferred_objective_plan_history').get() as { n: number }).n).toBe(1);
  });

  // A row whose key columns disagree with its own entry is not the entry the
  // store wrote: quarantined like a malformed one.
  it('quarantines a row whose id or finalisation disagrees with its entry', () => {
    const { db, store } = open();
    store.write(historyOf(entry('a', 1_000), entry('b', 2_000), entry('c', 3_000)));
    db.prepare('UPDATE deferred_objective_plan_history SET entry_json = ? WHERE id = ?')
      .run(JSON.stringify(historyOf(entry('zz', 1_000))), 'a');
    db.prepare('UPDATE deferred_objective_plan_history SET finalized_at_ms = ? WHERE id = ?').run(9_000, 'c');
    expect(store.read()?.entries.map((e) => e.id)).toEqual(['b']);
  });
});

describe('planHistoryStore interval schema', () => {
  const insertRow = (db: ReturnType<typeof open>['db'], id: string, value: unknown): void => {
    db.prepare('INSERT INTO deferred_objective_plan_history (id, finalized_at_ms, entry_json) VALUES (?, ?, ?)')
      .run(id, 7_200_000, JSON.stringify(value));
  };

  it('removes invalid and unversioned rows and preserves valid siblings', () => {
    const { db, store } = open();
    const record = (id: string) => entry(id, 7_200_000);
    const { deliveryExplanation: _omitted, ...incomplete } = record('no-evidence');
    insertRow(db, 'no-evidence', { version: 7, entries: [incomplete] });
    insertRow(db, 'wrong-id', { version: 7, entries: [record('other')] });
    insertRow(db, 'bad-origin', { version: 7, entries: [{ ...record('bad-origin'), preparation: {} }] });
    insertRow(db, 'retired-version', { version: 6, entries: [record('retired-version')] });
    insertRow(db, 'multiple', { version: 7, entries: [record('multiple'), record('other')] });
    insertRow(db, 'bad-time', { version: 7, entries: [{ ...record('bad-time'), finalizedAtMs: 42 }] });
    insertRow(db, 'bad-value', 'corrupt');
    insertRow(db, 'unversioned', record('unversioned'));
    insertRow(db, 'current', { version: 7, entries: [record('current')] });
    const before = totalChanges(db);
    const valid = [record('current')];
    expect(store.read()?.entries).toEqual(valid);
    expect(createPlanHistoryStore(db).read()?.entries).toEqual(valid);
    expect(totalChanges(db) - before).toBe(8);
  });

  it('reloads quarter-hour intervals without rewriting the row', () => {
    const { db, store } = open();
    const snapshot = historyOf(entry('quarter', 7_200_000));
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
});
