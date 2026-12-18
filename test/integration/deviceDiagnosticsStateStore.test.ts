import { createDeviceDiagnosticsStateStore } from '../../lib/diagnostics/deviceDiagnosticsStateStore';
import type { PersistedDayAggregate, PersistedDiagnosticsState } from '../../lib/diagnostics/deviceDiagnosticsModel';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, store: createDeviceDiagnosticsStateStore(db) };
};

const day = (unmetDemandMs: number): PersistedDayAggregate => ({
  unmetDemandMs,
  blockedByHeadroomMs: 0,
  blockedByCooldownBackoffMs: 0,
  targetDeficitMs: 0,
  budgetDeniedMs: 0,
  budgetDeniedKwh: 0,
  budgetDenialObserved: false,
  shedCount: 1,
  restoreCount: 1,
  failedActivationCount: 0,
  stableActivationCount: 0,
  shedToRestoreCount: 0,
  shedToRestoreTotalMs: 0,
  restoreToSetbackCount: 0,
  restoreToSetbackTotalMs: 0,
  restoreToSetbackMinMs: null,
  restoreToSetbackMaxMs: null,
  penaltyBumpCount: 0,
  penaltyMaxLevelSeen: 0,
});

/** Days inside the 21-day window as of the fake clock below. */
const TODAY = '2026-03-10';
const YESTERDAY = '2026-03-09';
const state = (devices: Record<string, Record<string, PersistedDayAggregate>>): PersistedDiagnosticsState => ({
  version: 2,
  windowDays: 21,
  generatedAt: 1_000,
  devicesById: Object.fromEntries(Object.entries(devices).map(([id, days]) => [id, { daysByDateKey: days }])),
});

const rowCount = (db: ReturnType<typeof open>['db']): number => (
  (db.prepare('SELECT COUNT(*) AS n FROM device_diagnostics_days').get() as { n: number }).n
);
const totalChanges = (db: ReturnType<typeof open>['db']): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-03-10T12:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('deviceDiagnosticsStateStore', () => {
  it('answers an empty, unrepaired state while empty, and round-trips one row per device-day', () => {
    const { db, store } = open();
    expect(store.read()).toEqual({ state: { version: 2, windowDays: 21, generatedAt: null, devicesById: {} }, repaired: false });
    const written = state({ 'dev-1': { [TODAY]: day(10), [YESTERDAY]: day(20) }, 'dev-2': { [TODAY]: day(30) } });
    store.write(written);
    expect(store.read()).toEqual({ state: written, repaired: false });
    expect(rowCount(db)).toBe(3);
  });

  // The service mutates its state tree in place between flushes, so the diff
  // base is the row's JSON as last written, never an object reference.
  it('writes only the device-days that changed, after in-place mutation, and deletes the ones that went', () => {
    const { db, store } = open();
    const live = state({ 'dev-1': { [TODAY]: day(10), [YESTERDAY]: day(20) } });
    store.write(live);
    const changes = totalChanges(db);
    live.devicesById['dev-1']!.daysByDateKey[TODAY]!.unmetDemandMs = 11;
    delete live.devicesById['dev-1']!.daysByDateKey[YESTERDAY];
    live.generatedAt = 2_000;
    store.write(live);
    // One day upserted, one deleted, `generatedAt` rewritten.
    expect(totalChanges(db) - changes).toBe(3);
    expect(store.read().state).toEqual(live);
    store.write(live);
    expect(totalChanges(db) - changes).toBe(3);
  });

  it('diffs the first write of a fresh store against the rows on disk', () => {
    const { db, store } = open();
    store.write(state({ 'dev-1': { [TODAY]: day(10), [YESTERDAY]: day(20) } }));
    const blind = createDeviceDiagnosticsStateStore(db);
    blind.write(state({ 'dev-1': { [TODAY]: day(10) } }));
    expect(rowCount(db)).toBe(1);
  });

  it('runs the version sanitisation on read, and a write of the reset state clears the old rows', () => {
    const { db, store } = open();
    store.write({ ...state({ 'dev-1': { [TODAY]: day(10), '2025-01-01': day(5) } }), version: 1 });
    const read = store.read();
    expect(read).toMatchObject({ repaired: true, resetReason: expect.stringContaining('version mismatch') });
    // The rows on disk are the diff base, so the service's repair write
    // (the reset, empty state) deletes every old row rather than leaving
    // them under a state that no longer names them.
    store.write(read.state);
    expect(rowCount(db)).toBe(0);
    expect(store.read()).toEqual({ state: { version: 2, windowDays: 21, generatedAt: null, devicesById: {} }, repaired: false });
  });

  it('quarantines a row that does not parse and keeps the rest', () => {
    const { db, store } = open();
    store.write(state({ 'dev-1': { [TODAY]: day(10), [YESTERDAY]: day(20) } }));
    db.prepare('UPDATE device_diagnostics_days SET aggregate_json = ? WHERE date_key = ?').run('{not json', YESTERDAY);
    expect(Object.keys(store.read().state.devicesById['dev-1']!.daysByDateKey)).toEqual([TODAY]);
    expect(rowCount(db)).toBe(1);
  });

  it('keeps pre-integrator v2 rows distinguishable from an observed zero denial', () => {
    const { db, store } = open();
    const legacyDay = day(10) as unknown as Record<string, unknown>;
    delete legacyDay.budgetDeniedMs;
    delete legacyDay.budgetDeniedKwh;
    delete legacyDay.budgetDenialObserved;
    db.prepare(
      'INSERT INTO device_diagnostics_days (device_id, date_key, aggregate_json) VALUES (?, ?, ?)',
    ).run('dev-1', TODAY, JSON.stringify(legacyDay));
    db.prepare('INSERT INTO device_diagnostics_meta (key, value_json) VALUES (?, ?)')
      .run('version', JSON.stringify(2));
    db.prepare('INSERT INTO device_diagnostics_meta (key, value_json) VALUES (?, ?)')
      .run('windowDays', JSON.stringify(21));

    expect(store.read().state.devicesById['dev-1']!.daysByDateKey[TODAY]).toMatchObject({
      budgetDeniedMs: 0,
      budgetDeniedKwh: 0,
      budgetDenialObserved: false,
    });
  });
});
