/**
 * When PELS last wrote each device, per home, in the userdata database: the
 * repository behind `ActuationHydration.lastDeviceControlledMs`, the one store the
 * app's homes hydrate from and write through.
 *
 * Actuation history, so it lives in the userdata store by ruling
 * (`notes/settings-key-ownership.md` § "Which store a key lives in"; owner
 * ruling 2026-10-24): a settings write shipped the whole settings object to
 * Homey about nineteen times an hour, and one transient boot read could land
 * as an empty map that the next shed then persisted over the stored history.
 * A userdata read does not fail that way, and a write costs the rows that
 * changed.
 */
import type { UserdataDatabase } from '../store/userdataDatabase';
import type { HomeId } from '../utils/settingsKeys';
import type { ActuationHydration } from '../ports/actuationHistory';

export type LastControlledRepository = {
  /** This home's map, device id to epoch ms; empty when it holds none. Throws only on I/O. */
  read(homeId: HomeId): Record<string, number>;
  /** Make the store hold exactly `lastControlledMs` for this home, touching only the devices that differ. */
  write(homeId: HomeId, lastControlledMs: Readonly<Record<string, number>>): void;
};

export const createLastControlledRepository = (db: UserdataDatabase): LastControlledRepository => {
  db.exec(`CREATE TABLE IF NOT EXISTS device_last_controlled (
  home_id TEXT NOT NULL, device_id TEXT NOT NULL, at_ms REAL NOT NULL,
  PRIMARY KEY (home_id, device_id)
) WITHOUT ROWID`);
  const load = db.prepare('SELECT device_id AS deviceId, at_ms AS atMs FROM device_last_controlled WHERE home_id = ?');
  const upsert = db.prepare('INSERT INTO device_last_controlled (home_id, device_id, at_ms) VALUES (?, ?, ?) '
    + 'ON CONFLICT (home_id, device_id) DO UPDATE SET at_ms = excluded.at_ms');
  const remove = db.prepare('DELETE FROM device_last_controlled WHERE home_id = ? AND device_id = ?');
  // What each home's rows last were, as values: the executor hands over the
  // map it keeps mutating, so a reference would always compare equal.
  const bases = new Map<HomeId, Map<string, number>>();

  const readRows = (homeId: HomeId): Map<string, number> => {
    const rows = new Map<string, number>();
    for (const row of load.all(homeId) as Array<{ deviceId: string; atMs: number }>) {
      if (Number.isFinite(row.atMs)) rows.set(row.deviceId, row.atMs);
    }
    return rows;
  };

  const writeRows = (homeId: HomeId, next: Readonly<Record<string, number>>): void => {
    const base = bases.get(homeId) ?? readRows(homeId);
    for (const [deviceId, atMs] of Object.entries(next)) {
      if (base.get(deviceId) !== atMs) upsert.run(homeId, deviceId, atMs);
    }
    for (const deviceId of base.keys()) {
      if (!Object.hasOwn(next, deviceId)) remove.run(homeId, deviceId);
    }
    bases.set(homeId, new Map(Object.entries(next)));
  };

  return {
    read: (homeId) => {
      const rows = readRows(homeId);
      bases.set(homeId, rows);
      return Object.fromEntries(rows);
    },
    write: (homeId, lastControlledMs) => {
      try {
        db.transaction(() => writeRows(homeId, lastControlledMs));
      } catch (error) {
        // The rows on disk are what the database last committed.
        bases.delete(homeId);
        throw error;
      }
    },
  };
};

/**
 * The one last-controlled store every home of the app hydrates from and writes
 * through, keyed by home id.
 */
export type LastControlledStore = {
  /** Hand `actuation` what the store holds for `homeId`. Throws only on I/O. */
  hydrate(homeId: HomeId, actuation: ActuationHydration): void;
  /** Make the store hold exactly `lastControlledMs` for this home, touching only the devices that differ. */
  write(homeId: HomeId, lastControlledMs: Readonly<Record<string, number>>): void;
};

export const createLastControlledStore = (repository: LastControlledRepository): LastControlledStore => ({
  hydrate: (homeId, actuation) => actuation.loadLastControlled(repository.read(homeId)),
  write: (homeId, lastControlledMs) => repository.write(homeId, lastControlledMs),
});
