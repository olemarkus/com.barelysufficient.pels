import type { UserdataDatabase } from './userdataDatabase';
import { compareTextByCodeUnits } from '../../packages/shared-domain/src/textOrder';

/** One table of the userdata database: its rows and the bytes its columns hold. */
export type UserdataTableSize = { table: string; rows: number; bytes: number };

export type UserdataTableSizes = {
  /** The database file's pages, without the write-ahead log. */
  databaseBytes: number;
  /** Every table, largest first. */
  tables: UserdataTableSize[];
};

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const readNumber = (row: unknown, key: string): number => {
  const value = (row as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
};

/**
 * Row counts and stored bytes of every table, for diagnostics. Each value
 * counts as its byte length (a number or a null counts as its text). Reads
 * every row once, so it is for a report capture, not a control path.
 */
export const readUserdataTableSizes = (db: UserdataDatabase): UserdataTableSizes => {
  const names = (db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as Array<{ name: string }>).map((row) => row.name);
  const tables = names.map((table): UserdataTableSize => {
    const columns = (db.prepare(`PRAGMA table_info(${quote(table)})`).all() as Array<{ name: string }>)
      .map((column) => `coalesce(length(CAST(${quote(column.name)} AS BLOB)), 0)`);
    const bytes = columns.length > 0 ? columns.join(' + ') : '0';
    const row = db.prepare(`SELECT count(*) AS rows, coalesce(sum(${bytes}), 0) AS bytes FROM ${quote(table)}`).get();
    return { table, rows: readNumber(row, 'rows'), bytes: readNumber(row, 'bytes') };
  }).sort((left, right) => right.bytes - left.bytes || compareTextByCodeUnits(left.table, right.table));
  const pageCount = readNumber(db.prepare('PRAGMA page_count').get(), 'page_count');
  const pageSize = readNumber(db.prepare('PRAGMA page_size').get(), 'page_size');
  return { databaseBytes: pageCount * pageSize, tables };
};
