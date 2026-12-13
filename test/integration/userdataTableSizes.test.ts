import { describe, expect, it } from 'vitest';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { readUserdataTableSizes } from '../../lib/store/userdataTableSizes';

describe('readUserdataTableSizes', () => {
  it('counts every table\'s rows and stored bytes, largest first', () => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    db.exec('CREATE TABLE small (id TEXT PRIMARY KEY, value TEXT)');
    db.exec('CREATE TABLE "odd ""name""" (id INTEGER PRIMARY KEY, payload BLOB, note TEXT)');
    db.prepare('INSERT INTO small VALUES (?, ?)').run('a', 'bc');
    db.prepare('INSERT INTO "odd ""name""" VALUES (?, ?, ?)').run(12, Buffer.alloc(100), null);
    db.prepare('INSERT INTO "odd ""name""" VALUES (?, ?, ?)').run(3, Buffer.alloc(50), 'é');

    const sizes = readUserdataTableSizes(db);

    // An integer counts as its text; a null counts as nothing; text counts in UTF-8 bytes.
    expect(sizes.tables.slice(0, 2)).toEqual([
      { table: 'odd "name"', rows: 2, bytes: 2 + 100 + 1 + 50 + 2 },
      { table: 'small', rows: 1, bytes: 3 },
    ]);
    expect(sizes.tables.find((table) => table.table === 'meta')).toEqual({ table: 'meta', rows: 0, bytes: 0 });
    expect(sizes.databaseBytes).toBeGreaterThan(0);
    db.close();
  });
});
