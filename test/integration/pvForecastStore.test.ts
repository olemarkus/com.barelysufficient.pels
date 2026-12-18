import { describe, expect, it } from 'vitest';
import { createPvForecastStateStore } from '../../lib/solar/pvForecastStateStore';
import type { PvForecastServiceState } from '../../lib/solar/pvForecastService';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { classifyHourNetEvidence, type PvHourBucket } from '../../packages/shared-domain/src/solar/pvGenerationHistory';

const HOUR_MS = 3_600_000;
const BASE = Date.UTC(2026, 5, 21, 10, 0, 0);
const hourKey = (offset: number): string => String(BASE + offset * HOUR_MS);

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, store: createPvForecastStateStore(db) };
};

const totalChanges = (db: UserdataDatabase): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

// Three recorded hours, irradiance for two of them, one gap-tainted, and the cursor.
const recorded = (): PvForecastServiceState => ({
  history: {
    lastSampleMs: BASE + 2.5 * HOUR_MS,
    lastGenerationW: 900,
    lastNetW: -300,
    hourly: {
      [hourKey(0)]: { kwh: 0.8, coveredMs: HOUR_MS, netMs: HOUR_MS, importMs: 0, exportMs: 600_000 },
      [hourKey(1)]: { kwh: 1.1, coveredMs: HOUR_MS },
      [hourKey(2)]: { kwh: 0.4, coveredMs: 1_800_000 },
    },
    taintedHourStarts: { [hourKey(1)]: true },
  },
  irradianceByHour: { [hourKey(0)]: 520, [hourKey(1)]: 610 },
});

describe('pvForecastStateStore', () => {
  it('answers absent while empty, and round-trips a state', () => {
    const { store } = open();
    expect(store.read()).toEqual({ kind: 'absent' });
    store.write(recorded());
    expect(store.read()).toEqual({ kind: 'loaded', state: recorded() });
  });

  it('a persist rewrites the hour that changed and the cursor, not the history around them', () => {
    const { db, store } = open();
    store.write(recorded());
    const next = recorded();
    next.history.hourly[hourKey(2)] = { kwh: 0.6, coveredMs: 2_400_000 };
    next.history.lastSampleMs = BASE + 2.7 * HOUR_MS;
    const before = totalChanges(db);
    store.write(next);
    expect(totalChanges(db) - before).toBe(2);
    expect(createPvForecastStateStore(db).read()).toEqual({ kind: 'loaded', state: next });
  });

  it('drops a stored hour that could not have been recorded, keeping the rest', () => {
    // A bucket covering more than an hour would forge training evidence.
    const { db, store } = open();
    store.write(recorded());
    db.prepare('UPDATE pv_forecast_hours SET row_json = ? WHERE hour_start = ?')
      .run(JSON.stringify({ bucket: { kwh: 5, coveredMs: 2 * HOUR_MS } }), hourKey(2));
    const read = createPvForecastStateStore(db).read();
    expect(read.kind === 'loaded' && Object.keys(read.state.history.hourly)).toEqual([hourKey(0), hourKey(1)]);
  });
});

describe('pvForecastStateStore hour rows', () => {
  /** The bucket a stored hour row reads back as, or `undefined` when the row is dropped. */
  const readBack = (bucket: unknown): PvHourBucket | undefined => {
    const { db } = open();
    db.prepare('INSERT INTO pv_forecast_hours (hour_start, row_json) VALUES (?, ?)')
      .run(hourKey(0), JSON.stringify({ bucket, irradianceWm2: 500 }));
    const read = createPvForecastStateStore(db).read();
    return read.kind === 'loaded' ? read.state.history.hourly[hourKey(0)] : undefined;
  };

  it('keeps valid evidence fields', () => {
    const bucket = { kwh: 1.2, coveredMs: HOUR_MS, netMs: HOUR_MS, importMs: 0, exportMs: 600_000 };
    expect(readBack(bucket)).toEqual(bucket);
  });

  it('omits each junk evidence field individually, keeping the hour itself', () => {
    expect(readBack({
      kwh: 1.2, coveredMs: HOUR_MS, netMs: Number.NaN, importMs: -5, exportMs: HOUR_MS + 1,
    })).toEqual({ kwh: 1.2, coveredMs: HOUR_MS });
    expect(readBack({ kwh: 1.2, coveredMs: HOUR_MS, netMs: HOUR_MS, importMs: 'junk', exportMs: 0 }))
      .toEqual({ kwh: 1.2, coveredMs: HOUR_MS, netMs: HOUR_MS, exportMs: 0 });
  });

  it('bounds import/export sub-durations by netMs, so a corrupt row cannot classify unclamped', () => {
    // Each field passes the coveredMs check alone; unbounded, importMs would
    // classify the hour 'unclamped' (importMs >= 0.95 x netMs).
    const bucket = readBack({ kwh: 1.2, coveredMs: HOUR_MS, netMs: 0.95 * HOUR_MS, importMs: HOUR_MS, exportMs: HOUR_MS });
    expect(bucket).toEqual({ kwh: 1.2, coveredMs: HOUR_MS, netMs: 0.95 * HOUR_MS });
    expect(classifyHourNetEvidence(bucket!)).toBe('suspect');
  });

  it('collapses the sub-duration bound to zero when netMs itself is invalid', () => {
    expect(readBack({ kwh: 1.2, coveredMs: HOUR_MS, netMs: -1, importMs: 600_000, exportMs: 0 }))
      .toEqual({ kwh: 1.2, coveredMs: HOUR_MS, exportMs: 0 });
  });

  it('drops a bucket whose coveredMs is negative or exceeds a physical hour', () => {
    expect(readBack({ kwh: 5, coveredMs: 10 * HOUR_MS, netMs: 10 * HOUR_MS, importMs: 10 * HOUR_MS })).toBeUndefined();
    expect(readBack({ kwh: 1.2, coveredMs: -1, netMs: 0 })).toBeUndefined();
  });

  it('strips unknown bucket fields', () => {
    expect(readBack({ kwh: 1.2, coveredMs: HOUR_MS, netMs: HOUR_MS, futureEvidenceMs: 123 }))
      .toEqual({ kwh: 1.2, coveredMs: HOUR_MS, netMs: HOUR_MS });
  });
});
