// Main's passive heating observations (`lib/diagnostics/heatingShadowCollector.ts`)
// in their own userdata store (`heatingShadowStore.ts`), apart from the power
// tracker: collected at meter ingest, checkpointed once a minute, read by the
// daily report.
import { describe, expect, it, vi } from 'vitest';
import { HeatingShadowCollector } from '../../lib/diagnostics/heatingShadowCollector';
import { recordHeatingShadow } from '../../lib/diagnostics/heatingShadow';
import {
  createDeferredHeatingShadowStore, createHeatingShadowStore, type HeatingShadowStore,
} from '../../lib/diagnostics/heatingShadowStore';
import type { HeatingShadowDevice } from '../../lib/diagnostics/heatingShadowTypes';
import { createTrackerStore } from '../../lib/power/trackerStore';
import { DAILY_DIAGNOSTICS_REPORT } from '../../lib/utils/settingsKeys';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { partialDouble } from '../helpers/partialDouble';

const START = Date.UTC(2026, 10, 2);
const MINUTE_MS = 60_000;
const TIME_ZONE = 'Europe/Oslo';

function device(minute: number, managed = true): DeviceSurfaces {
  const powerKw = minute < 15 ? 1 : 0;
  return partialDouble<DeviceSurfaces>({
    id: 'room', name: 'Room', deviceType: 'temperature', available: true, managed,
    measuredPowerKw: powerKw, measuredPowerIsDirectMeasurement: true,
    measuredPowerObservedAtMs: START - 24 * 3_600_000,
    binaryControl: { on: true },
    temperature: { currentTemperature: 20 + minute / 100,
      target: { id: 'target_temperature', value: 21, unit: '°C' } },
  });
}

/** The daily report switch as Homey's settings hold it. */
const dailyReport = (on: boolean) => {
  const values = new Map<string, unknown>([[DAILY_DIAGNOSTICS_REPORT, on]]);
  return { get: (key: string) => values.get(key), turn: (next: boolean) => values.set(DAILY_DIAGNOSTICS_REPORT, next) };
};

const collectorOn = (
  store: HeatingShadowStore, outdoorC: () => number | undefined = () => undefined, timeZone = TIME_ZONE,
  settings = dailyReport(true),
) => new HeatingShadowCollector(store, settings, () => 'heating', () => timeZone, outdoorC);

/** Half an hour of five-minute samples: a quarter hour heating at 1 kW, then one idle. */
function collect(db: UserdataDatabase): HeatingShadowCollector {
  let minute = 0;
  const collector = collectorOn(createHeatingShadowStore(db), () => (minute < 15 ? -2 : undefined));
  for (; minute <= 30; minute += 5) collector.record(() => [device(minute)], START + minute * MINUTE_MS);
  return collector;
}

const totalChanges = (db: UserdataDatabase): number => (
  (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count
);
const rowCount = (db: UserdataDatabase, sql: string): number => (db.prepare(sql).get() as { count: number }).count;

describe('Main heating observations in their own store', () => {
  it('records chronological heating and idle evidence apart from the power tracker', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const collector = collect(db);
    const day = createHeatingShadowStore(db).load()!.days[0]!;
    expect(day.devices.room!.intervals).toHaveLength(2);
    expect(day.devices.room!.intervals[0]!.inputKWh).toBeCloseTo(0.25);
    expect(day.devices.room!.intervals[1]!.inputKWh).toBe(0);
    expect(day.outdoor).toMatchObject([
      { state: 'available', temperatureC: -2 }, { state: 'unavailable' },
    ]);
    expect(collector.readDaily(START + 24 * 3_600_000)?.title).toBe('Daily heating observations');
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'power_tracker%'").all()).toEqual([]);
    db.close();
  });

  it('continues the stored chronology after a restart and checkpoints only the rows that changed', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    collect(db);
    const store = createDeferredHeatingShadowStore(() => db);
    const restarted = collectorOn(store);
    const before = totalChanges(db);
    restarted.record(() => [device(35)], START + 35 * MINUTE_MS);
    // Stable history is separate rows: this checkpoint updates only the open window.
    expect(totalChanges(db) - before).toBe(1);
    const room = store.load()!.days[0]!.devices.room!;
    expect(room.intervals[0]!.inputKWh).toBeCloseTo(0.25);
    expect(room.window!.last.atMs).toBe(START + 35 * MINUTE_MS);
    db.close();
  });

  it('replaces expired days on a cold save and retries a rolled-back checkpoint', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    collect(db);
    const store = createHeatingShadowStore(db);
    const at = START + 4 * 86_400_000;
    const fresh = recordHeatingShadow(undefined, [], at, 3, TIME_ZONE);
    store.save(fresh);
    expect(createHeatingShadowStore(db).load()).toEqual(fresh);
    const revised = recordHeatingShadow(fresh, [], at + MINUTE_MS, 4, TIME_ZONE);
    db.exec(`CREATE TRIGGER reject_point BEFORE INSERT ON heating_shadow_rows
      WHEN NEW.key LIKE '%/outdoor/%' BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    expect(() => store.save(revised)).toThrow('write failed');
    db.exec('DROP TRIGGER reject_point');
    expect(createHeatingShadowStore(db).load()).toEqual(fresh);
    store.save(revised);
    expect(createHeatingShadowStore(db).load()).toEqual(revised);
    db.close();
  });

  it('writes at most one checkpoint a minute', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createHeatingShadowStore(db);
    const save = vi.spyOn(store, 'save');
    const collector = collectorOn(store);
    for (let seconds = 0; seconds <= 120; seconds += 10) collector.record(() => [device(0)], START + seconds * 1000);
    expect(save.mock.calls.map(([state]) => state.days[0]!.devices.room!.window!.last.atMs))
      .toEqual([START, START + 60_000, START + 120_000]);
    db.close();
  });

  it('quarantines malformed rows together, and collection starts again', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    collect(db);
    db.prepare("UPDATE heating_shadow_rows SET value_json = 'null' WHERE key LIKE '%/interval/%'").run();
    expect(createHeatingShadowStore(db).load()).toBeNull();
    expect(rowCount(db, 'SELECT COUNT(*) AS count FROM heating_shadow_rows')).toBe(0);
    db.close();
  });

  it.each(['orphan', 'timestamp mismatch', 'duplicate timestamp'])('quarantines %s rows outside the canonical layout', (fault) => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    collect(db);
    if (fault === 'orphan') {
      db.prepare('INSERT INTO heating_shadow_rows (key, value_json) VALUES (?, ?)').run('2026-11-02/unused', 'null');
    } else if (fault === 'duplicate timestamp') {
      db.exec(`INSERT INTO heating_shadow_rows
        SELECT key || '0', value_json FROM heating_shadow_rows WHERE key LIKE '%/outdoor/%' LIMIT 1`);
    } else {
      db.prepare("UPDATE heating_shadow_rows SET key = key || '/mismatch' WHERE key LIKE '%/interval/%'").run();
    }
    expect(createHeatingShadowStore(db).load()).toBeNull();
    db.close();
  });

  it('deletes the observations Test builds kept among the power tracker rows', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const buckets = { '2026-11-02T00:00:00.000Z': 1.25 };
    createTrackerStore(db).save('main', { buckets });
    const insert = db.prepare('INSERT INTO power_tracker_scalars (home_id, key, value_json) VALUES (?, ?, ?)');
    insert.run('main', 'heatingShadow', '{"layoutVersion":1}');
    insert.run('main', 'heatingShadow/2026-11-02/outdoor/1', '{}');
    insert.run('cabin', 'heatingShadow/2026-11-02/outdoor/1', '{}');
    expect(createTrackerStore(db).load('main')).toEqual({ buckets });
    expect(rowCount(db, "SELECT COUNT(*) AS count FROM power_tracker_scalars WHERE key LIKE 'heatingShadow%'"))
      .toBe(0);
    db.close();
  });

  it('excludes indirect power and interrupts evidence when the device becomes unmanaged', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createHeatingShadowStore(db);
    collectorOn(store).record(() => [{ ...device(0), measuredPowerIsDirectMeasurement: false }], START);
    expect(store.load()).toBeNull();
    const collector = collectorOn(store);
    collector.record(() => [device(0)], START);
    collector.record(() => [device(5, false)], START + 5 * MINUTE_MS);
    const room = store.load()!.days[0]!.devices.room!;
    expect(room.window).toBeUndefined();
    expect(room.interruptions).toBe(1);
    db.close();
  });

  it('uses the meter sample time when a device returns with a held measurement', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createHeatingShadowStore(db);
    const collector = collectorOn(store);
    const held = device(0);
    collector.record(() => [held], START);
    collector.record(() => [], START + MINUTE_MS);
    collector.record(() => [held], START + 2 * MINUTE_MS);
    collector.record(() => [held], START + 2 * MINUTE_MS);
    const room = store.load()!.days[0]!.devices.room!;
    expect(room.window!.start.atMs).toBe(START + 2 * MINUTE_MS);
    expect(room.changes.map((change) => change.atMs)).toEqual([START, START + 2 * MINUTE_MS]);
    db.close();
  });

  it('contains collection failures without stopping the meter sample', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = createHeatingShadowStore(db);
    expect(() => collectorOn(store, () => undefined, 'invalid/timezone').record(() => [device(0)], START))
      .not.toThrow();
    expect(() => collectorOn(store, () => { throw new Error('weather unavailable'); }).record(() => [device(0)], START))
      .not.toThrow();
    expect(store.load()).toBeNull();
    db.close();
  });

  it('reads a store that failed at boot again at the next checkpoint, and writes nothing before', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const start = Date.UTC(2026, 10, 2, 9);
    const source = (atMs: number): HeatingShadowDevice => ({ id: 'room',
      signal: { temperatureCapability: 'measure_temperature', temperatureRole: 'unclassified',
        targetCapability: 'target_temperature', electricalInput: 'held_reported_direct_power' },
      reading: { atMs, temperatureC: 20, powerKw: 1, targetC: 22, control: 'enabled' },
    });
    const previousDay = recordHeatingShadow(undefined, [source(start - 86_400_000)], start - 86_400_000, -2, TIME_ZONE);
    const earlier = recordHeatingShadow(previousDay, [source(start)], start, -2, TIME_ZONE);
    const real = createHeatingShadowStore(db);
    real.save(recordHeatingShadow(earlier, [source(start + 300_000)], start + 300_000, -2, TIME_ZONE));
    const flaky: HeatingShadowStore = {
      load: vi.fn<HeatingShadowStore['load']>()
        .mockImplementationOnce(() => { throw new Error('disk busy'); })
        .mockImplementation(() => real.load()),
      save: vi.fn<HeatingShadowStore['save']>((state) => real.save(state)),
    };
    const heater = partialDouble<DeviceSurfaces>({ ...device(0), temperature: { currentTemperature: 20,
      target: { id: 'target_temperature', value: 22, unit: '°C' } } });
    const collector = collectorOn(flaky);
    collector.record(() => [heater], start + 1_800_000);
    expect(flaky.save).not.toHaveBeenCalled();
    collector.record(() => [heater], start + 1_860_000);
    const restored = real.load();
    expect(restored?.days.map((day) => day.dateKey)).toEqual(['2026-11-01', '2026-11-02']);
    const room = restored?.days[1]?.devices.room;
    expect(room?.intervals).toMatchObject([{ startMs: start, endMs: start + 300_000, inputKWh: 1 / 12 }]);
    expect(room?.window?.start.atMs).toBe(start + 1_800_000);
    db.close();
  });

  it('answers the daily report only once the stored observations are read', () => {
    const unreadable: HeatingShadowStore = { load: () => { throw new Error('database closed'); }, save: vi.fn() };
    const collector = collectorOn(unreadable);
    collector.record(() => [device(0)], START);
    expect(unreadable.save).not.toHaveBeenCalled();
    expect(() => collector.readDaily(START + 24 * 3_600_000)).toThrow('database closed');
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    expect(collectorOn(createHeatingShadowStore(db)).readDaily(START)).toBeUndefined();
    db.close();
  });
});

describe('heating observations follow the daily report switch', () => {
  const spiedStore = (db: UserdataDatabase): HeatingShadowStore => {
    const real = createHeatingShadowStore(db);
    return {
      load: vi.fn<HeatingShadowStore['load']>(() => real.load()),
      save: vi.fn<HeatingShadowStore['save']>((state) => real.save(state)),
    };
  };

  it('reads no device and touches no store while the report is off', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = spiedStore(db);
    const readDevices = vi.fn(() => [device(0)]);
    const collector = collectorOn(store, () => -2, TIME_ZONE, dailyReport(false));
    for (let minute = 0; minute <= 30; minute += 5) collector.record(readDevices, START + minute * MINUTE_MS);
    expect(readDevices).not.toHaveBeenCalled();
    expect(store.load).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    expect(createHeatingShadowStore(db).load()).toBeNull();
    db.close();
  });

  it('starts recording from the sample after the owner turns the report on', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const settings = dailyReport(false);
    const collector = collectorOn(createHeatingShadowStore(db), () => undefined, TIME_ZONE, settings);
    collector.record(() => [device(0)], START);
    settings.turn(true);
    for (let minute = 10; minute <= 30; minute += 5) collector.record(() => [device(minute)], START + minute * MINUTE_MS);
    const room = createHeatingShadowStore(db).load()!.days[0]!.devices.room!;
    expect(room.intervals[0]!.startMs).toBe(START + 10 * MINUTE_MS);
    db.close();
  });

  it('writes nothing while off and bridges no interval across the time it was off', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    const store = spiedStore(db);
    const settings = dailyReport(true);
    const collector = collectorOn(store, () => undefined, TIME_ZONE, settings);
    for (let minute = 0; minute <= 10; minute += 5) collector.record(() => [device(minute)], START + minute * MINUTE_MS);
    settings.turn(false);
    vi.mocked(store.save).mockClear();
    const readDevices = vi.fn(() => [device(0)]);
    for (let minute = 15; minute <= 40; minute += 5) collector.record(readDevices, START + minute * MINUTE_MS);
    expect(readDevices).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    settings.turn(true);
    for (let minute = 45; minute <= 75; minute += 5) collector.record(() => [device(minute)], START + minute * MINUTE_MS);
    const room = createHeatingShadowStore(db).load()!.days[0]!.devices.room!;
    const spans = [...room.intervals, ...(room.window ? [{ startMs: room.window.start.atMs, endMs: room.window.last.atMs }] : [])];
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.startMs >= START + 45 * MINUTE_MS || span.endMs <= START + 10 * MINUTE_MS).toBe(true);
    }
    expect(spans.some((span) => span.startMs >= START + 45 * MINUTE_MS)).toBe(true);
    db.close();
  });
});
