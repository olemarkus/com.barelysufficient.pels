/**
 * The learned PV-forecast state's rows in the userdata database, behind the
 * port the controller persists through (`PvForecastStore`).
 *
 * The state is up to 90 days of hourly generation buckets with the irradiance
 * recorded beside them, plus the history's sample cursor. Each hour is one row
 * and each cursor field one JSON row, so the five-minute persist writes the hour
 * that changed and the cursor, not the 90 days around them. It used to ride
 * `homey.settings` as one blob behind a written-before marker and a key-list
 * cross-check, because a transient settings miss could read as a fresh install
 * and let the persist overwrite the history. A userdata read answers
 * affirmatively: no rows is absence, and only a throw is a failed read.
 *
 * Rows are validated as read: a bucket's coverage and net evidence are held to
 * what in-memory accrual can produce, so a corrupt row cannot forge training
 * evidence. A row with nothing valid left is the store's own damage,
 * regenerable by ruling, and is dropped (`createJsonRowTable`).
 */
import { createJsonRowTable } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { PvHourBucket } from '../../packages/shared-domain/src/solar/pvGenerationHistory';
import type { PvForecastServiceState } from './pvForecastService';
import type { PvForecastStateRead, PvForecastStore } from './pvForecastStore';

// An hour row's key is its start in epoch milliseconds.
const isHourKey = (key: string): boolean => Number.isFinite(Number(key));

// Physical ceiling for an hourly bucket's covered/evidence durations. In-memory
// accrual clamps every segment to the hour boundary (`pvGenerationHistory`), so a
// stored `coveredMs` above this is corrupt — bounding it here stops an oversized
// value (and the net/import sub-durations it would otherwise admit) from forging
// `unclamped` net-evidence that trains the PV gain.
const ONE_HOUR_MS = 60 * 60 * 1000;

// Net-evidence durations are valid only when finite, non-negative, and within
// their accrual bound. A junk field is OMITTED (the hour then classifies
// 'unknown') rather than dropping the whole hour — evidence degrades, energy stays.
const isEvidenceMs = (value: unknown, maxMs: number): value is number => (
  isFiniteNumber(value) && value >= 0 && value <= maxMs
);

/** One stored bucket, or nothing when its energy or coverage is not a real one. */
const normalizeBucket = (value: unknown): PvHourBucket | undefined => {
  if (!isUnknownRecord(value) || !isFiniteNumber(value.kwh) || !isEvidenceMs(value.coveredMs, ONE_HOUR_MS)) {
    return undefined;
  }
  // netMs is bounded by coveredMs; importMs/exportMs are SUB-durations of the
  // net-covered time — in-memory accrual can never produce more, so a row
  // claiming otherwise (e.g. importMs == coveredMs with netMs below it, which
  // would classify a corrupt hour 'unclamped') drops the offending field. With
  // netMs itself invalid the sub-duration bound collapses to 0.
  const netMs = isEvidenceMs(value.netMs, value.coveredMs) ? value.netMs : undefined;
  const subDurationBoundMs = Math.min(netMs ?? 0, value.coveredMs);
  return {
    kwh: value.kwh,
    coveredMs: value.coveredMs,
    ...(netMs === undefined ? {} : { netMs }),
    ...(isEvidenceMs(value.importMs, subDurationBoundMs) ? { importMs: value.importMs } : {}),
    ...(isEvidenceMs(value.exportMs, subDurationBoundMs) ? { exportMs: value.exportMs } : {}),
  };
};

/** One hour's row: its generation bucket, the irradiance recorded for it, and its gap taint. */
type PvHourRow = { bucket?: PvHourBucket; irradianceWm2?: number; tainted?: true };

/** The history's sample cursor, one row per field. */
const CURSOR_FIELDS = ['lastSampleMs', 'lastGenerationW', 'lastNetW'] as const;
const isCursorField = (key: string): boolean => (CURSOR_FIELDS as readonly string[]).includes(key);

const acceptHourRow = (value: unknown, key: string): PvHourRow | undefined => {
  if (!isHourKey(key) || !isUnknownRecord(value)) return undefined;
  const bucket = normalizeBucket(value.bucket);
  const row: PvHourRow = {
    ...(bucket === undefined ? {} : { bucket }),
    ...(isFiniteNumber(value.irradianceWm2) ? { irradianceWm2: value.irradianceWm2 } : {}),
    ...(value.tainted === true ? { tainted: true as const } : {}),
  };
  return Object.keys(row).length === 0 ? undefined : row;
};

const toHourRows = (state: PvForecastServiceState): Map<string, PvHourRow> => {
  const { hourly, taintedHourStarts = {} } = state.history;
  const keys = new Set([
    ...Object.keys(hourly), ...Object.keys(state.irradianceByHour), ...Object.keys(taintedHourStarts),
  ]);
  return new Map([...keys].map((key) => {
    const bucket = hourly[key];
    const irradianceWm2 = state.irradianceByHour[key];
    return [key, {
      ...(bucket === undefined ? {} : { bucket }),
      ...(irradianceWm2 === undefined ? {} : { irradianceWm2 }),
      ...(taintedHourStarts[key] === true ? { tainted: true as const } : {}),
    }];
  }));
};

const fromRows = (
  hours: ReadonlyMap<string, PvHourRow>,
  cursor: ReadonlyMap<string, number>,
): PvForecastServiceState => {
  const rows = [...hours];
  const taintedHourStarts = Object.fromEntries(rows.flatMap(([key, row]) => (
    row.tainted === true ? [[key, true] as const] : []
  )));
  return {
    history: {
      hourly: Object.fromEntries(rows.flatMap(([key, row]) => (
        row.bucket === undefined ? [] : [[key, row.bucket] as const]
      ))),
      ...Object.fromEntries(CURSOR_FIELDS.flatMap((field) => {
        const value = cursor.get(field);
        return value === undefined ? [] : [[field, value] as const];
      })),
      ...(Object.keys(taintedHourStarts).length === 0 ? {} : { taintedHourStarts }),
    },
    irradianceByHour: Object.fromEntries(rows.flatMap(([key, row]) => (
      row.irradianceWm2 === undefined ? [] : [[key, row.irradianceWm2] as const]
    ))),
  };
};

export const createPvForecastStateStore = (db: UserdataDatabase): PvForecastStore => {
  const hours = createJsonRowTable(db, 'pv_forecast_hours', ['hour_start', 'row_json'], acceptHourRow);
  const cursor = createJsonRowTable<number>(
    db, 'pv_forecast_cursor', ['field', 'value_json'],
    (value, key) => (isCursorField(key) && isFiniteNumber(value) ? value : undefined),
  );
  const readState = (): PvForecastStateRead => {
    const storedHours = hours.read();
    const storedCursor = cursor.read();
    if (storedHours.size === 0 && storedCursor.size === 0) return { kind: 'absent' };
    return { kind: 'loaded', state: fromRows(storedHours, storedCursor) };
  };
  const writeRows = (state: PvForecastServiceState): void => {
    hours.write(toHourRows(state));
    cursor.write(new Map(CURSOR_FIELDS.flatMap((field) => {
      const value = state.history[field];
      return value === undefined ? [] : [[field, value] as const];
    })));
  };
  return {
    read: () => {
      try {
        return db.transaction(readState);
      } catch {
        return { kind: 'unreadable' };
      }
    },
    write: (state) => db.transaction(() => writeRows(state)),
  };
};
