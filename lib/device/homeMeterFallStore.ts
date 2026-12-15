/**
 * The home meter's falls at each device's lone switch-offs, in the userdata
 * database: one row per device, its falls as JSON, oldest first.
 *
 * Learned data, so it lives in the userdata database by ruling
 * (`notes/settings-key-ownership.md` § "Which store a key lives in"): a new fall
 * rewrites that device's row and nothing else. A row that does not read as falls
 * is deleted as read (`lib/store/jsonRowTable.ts`).
 *
 * A row is `{ version, falls }`. Falls of an earlier version were recorded
 * while other devices could move the home in the same minute, or before the
 * device's own reading showed it off, so a row of one is dropped as read,
 * once, and the device collects its falls afresh.
 */
import { createJsonRowTable, DROP_JSON_ROW } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

/** One lone switch-off as the home meter saw it. */
export type HomeMeterFall = {
  readonly atMs: number;
  readonly fallKw: number;
  /** The device's own reading at the switch-off; absent for a device without one. */
  readonly deviceDrawBeforeKw?: number;
};

/**
 * The falls' row format: falls recorded only while every other device PELS could
 * see held steady, and once the device's own reading showed it off.
 */
const FALLS_ROW_VERSION = 3;

type FallsRow = { readonly version: typeof FALLS_ROW_VERSION; readonly falls: readonly HomeMeterFall[] };

export type HomeMeterFallsByDeviceId = ReadonlyMap<string, readonly HomeMeterFall[]>;

export type HomeMeterFallRepository = {
  /** What the store holds; no devices when it holds none. Throws only on I/O. */
  read(): HomeMeterFallsByDeviceId;
  /** Persist `falls`, touching only the devices whose falls differ from what the store holds. */
  write(falls: HomeMeterFallsByDeviceId): void;
};

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** A stored row as falls: every entry a dated, finite fall, or the row is damage. */
const isFallEntry = (entry: unknown): entry is HomeMeterFall => (
  isUnknownRecord(entry) && isFiniteNumber(entry.atMs) && isFiniteNumber(entry.fallKw)
  && (entry.deviceDrawBeforeKw === undefined || isFiniteNumber(entry.deviceDrawBeforeKw))
);

const acceptFallsRow = (value: unknown): FallsRow | typeof DROP_JSON_ROW | undefined => {
  // The version 1 row: a bare list of falls.
  if (Array.isArray(value)) return DROP_JSON_ROW;
  if (!isUnknownRecord(value)) return undefined;
  if (value.version === 2) return DROP_JSON_ROW;
  if (value.version !== FALLS_ROW_VERSION) return undefined;
  const { falls } = value;
  if (!Array.isArray(falls) || !falls.every(isFallEntry)) return undefined;
  return {
    version: FALLS_ROW_VERSION,
    falls: falls.map(({ atMs, fallKw, deviceDrawBeforeKw }) => (
      deviceDrawBeforeKw === undefined ? { atMs, fallKw } : { atMs, fallKw, deviceDrawBeforeKw }
    )),
  };
};

const toFallsRows = (falls: HomeMeterFallsByDeviceId): Map<string, FallsRow> => new Map(
  [...falls].map(([deviceId, deviceFalls]) => [deviceId, { version: FALLS_ROW_VERSION, falls: deviceFalls }]),
);

export const createHomeMeterFallRepository = (db: UserdataDatabase): HomeMeterFallRepository => {
  const table = createJsonRowTable(db, 'device_home_meter_falls', ['device_id', 'falls_json'], acceptFallsRow);
  return {
    read: () => db.transaction(() => new Map([...table.read()].map(([deviceId, row]) => [deviceId, row.falls]))),
    write: (falls) => db.transaction(() => table.write(toFallsRows(falls))),
  };
};
