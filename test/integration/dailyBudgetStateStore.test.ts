import { createDailyBudgetStateStore } from '../../lib/dailyBudget/dailyBudgetStateStore';
import type { DailyBudgetState } from '../../lib/dailyBudget/dailyBudgetTypes';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, store: createDailyBudgetStateStore(db) };
};

const totalChanges = (db: ReturnType<typeof open>['db']): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

const hourly = (value: number): number[] => Array.from({ length: 24 }, () => value);

const TODAY_PLAN: DailyBudgetState = {
  dateKey: '2026-09-28',
  dayStartUtcMs: Date.UTC(2026, 8, 27, 22),
  plannedKWh: hourly(1),
  frozen: false,
  lastUsedNowKWh: 3.5,
};

const learned = (days: number, weight: number): DailyBudgetState => ({
  profileUncontrolled: { weights: hourly(weight), sampleCount: days },
  profileControlled: { weights: hourly(weight), sampleCount: days },
  profileControlledShare: 0.4,
  profileSampleCount: days,
  profileSplitSampleCount: days,
  profileObservedP50UncontrolledKWh: hourly(weight),
});

describe('dailyBudgetStateStore', () => {
  it('answers null while empty and round-trips the state', () => {
    const { store } = open();
    expect(store.read()).toBeNull();
    const state = { ...TODAY_PLAN, ...learned(12, 1 / 24) };
    store.write(state);
    expect(store.read()).toEqual(state);
  });

  it('rewrites only the fields that changed, and deletes one the state dropped', () => {
    const { db, store } = open();
    store.write({ ...TODAY_PLAN, ...learned(12, 1 / 24) });
    const changes = totalChanges(db);
    store.write({ ...TODAY_PLAN, ...learned(12, 1 / 24), lastUsedNowKWh: 4 });
    expect(totalChanges(db)).toBe(changes + 1);

    const { frozen: _frozen, ...withoutFrozen } = { ...TODAY_PLAN, ...learned(12, 1 / 24), lastUsedNowKWh: 4 };
    store.write(withoutFrozen);
    expect(createDailyBudgetStateStore(db).read()).toEqual(withoutFrozen);
  });

  it('deletes a row that does not parse, and keeps the rest', () => {
    const { db, store } = open();
    store.write(TODAY_PLAN);
    db.prepare("UPDATE daily_budget_state_fields SET value_json = '{' WHERE key = 'plannedKWh'").run();
    const { plannedKWh: _plannedKWh, ...rest } = TODAY_PLAN;
    expect(createDailyBudgetStateStore(db).read()).toEqual(rest);
    expect(createDailyBudgetStateStore(db).read()).toEqual(rest);
  });

  it('deletes the single learned profile earlier versions stored, and keeps the rest', () => {
    const { db, store } = open();
    store.write({ ...TODAY_PLAN, ...learned(12, 1 / 24) });
    db.prepare('INSERT INTO daily_budget_state_fields (key, value_json) VALUES (?, ?)')
      .run('profile', JSON.stringify({ weights: hourly(1 / 24), sampleCount: 12 }));

    expect(createDailyBudgetStateStore(db).read()).toEqual({ ...TODAY_PLAN, ...learned(12, 1 / 24) });
    const keys = db.prepare('SELECT key FROM daily_budget_state_fields').all() as Array<{ key: string }>;
    expect(keys.map(({ key }) => key)).not.toContain('profile');
  });

  it('reads rows that parse but make no daily-budget state as null, and the next write replaces them', () => {
    const { db, store } = open();
    store.write({ ...TODAY_PLAN, ...learned(12, 1 / 24) });
    db.prepare("UPDATE daily_budget_state_fields SET value_json = '\"junk\"' WHERE key = 'profileControlled'").run();
    const reopened = createDailyBudgetStateStore(db);
    expect(reopened.read()).toBeNull();

    reopened.write(TODAY_PLAN);
    expect(createDailyBudgetStateStore(db).read()).toEqual(TODAY_PLAN);
  });
});
