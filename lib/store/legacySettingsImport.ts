/**
 * The pieces left of the one-shot moves out of `homey.settings`: the key list
 * the retired-key cleanup reads, and the import mark a store writes in the
 * transaction that takes over data it held elsewhere, so that move runs once.
 *
 * A key list that cannot be read concludes nothing: the caller tries again on
 * a later boot (`notes/persisted-settings-state.md`).
 */
import type { SettingsPort } from '../ports/homeyRuntime';
import type { UserdataDatabase } from './userdataDatabase';

const importMarkKey = (key: string): string => `legacy_import:${key}`;

/**
 * Whether the legacy `key` was imported into `db`: the row
 * {@link writeLegacyImportMark} leaves in the database's `meta` table. Throws
 * only on I/O.
 */
export const hasLegacyImportMark = (db: UserdataDatabase, key: string): boolean => (
  db.prepare('SELECT 1 AS marked FROM meta WHERE key = ?').get(importMarkKey(key)) !== undefined
);

/**
 * Record that the legacy `key` was imported into `db`. Call it inside the
 * transaction that writes the imported rows, so the mark and the rows commit
 * together or not at all. Throws only on I/O.
 */
export const writeLegacyImportMark = (db: UserdataDatabase, key: string): void => {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING')
    .run(importMarkKey(key), 'imported');
};

/**
 * The settings keys that match; `null` when the list itself cannot be read,
 * which concludes nothing. An empty list is an empty store, a fresh install's
 * first boot, which holds no legacy key (`notes/persisted-settings-state.md`).
 */
export const listLegacySettingsKeys = (
  settings: SettingsPort,
  matches: (key: string) => boolean,
): string[] | null => {
  try {
    return settings.getKeys().filter(matches);
  } catch {
    return null;
  }
};
