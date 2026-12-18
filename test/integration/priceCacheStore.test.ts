import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPriceCacheStore } from '../../lib/price/priceCacheStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, store: createPriceCacheStore(db) };
};

const totalChanges = (db: ReturnType<typeof open>['db']): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

const TARIFF = [
  { time: 0, energyFeeExVat: 11.9, energyFeeIncVat: 23.79, dateKey: '2026-09-27T00:00:00' },
  { time: 1, energyFeeExVat: 11.9, energyFeeIncVat: 23.79, dateKey: '2026-09-27T00:00:00' },
];

describe('priceCacheStore', () => {
  it('answers null while empty and round-trips a cached value', () => {
    const { store } = open();
    expect(store.read('grid_tariff')).toBeNull();
    store.write('grid_tariff', TARIFF);
    expect(store.read('grid_tariff')).toEqual(TARIFF);
  });

  it('writes nothing for a value equal to the one held', () => {
    const { db, store } = open();
    store.write('grid_tariff', TARIFF);
    const changes = totalChanges(db);
    store.write('grid_tariff', structuredClone(TARIFF));
    expect(totalChanges(db)).toBe(changes);
  });

  it('keeps what it wrote across a reopen of the file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pels-price-cache-'));
    const file = path.join(dir, 'pels.sqlite');
    try {
      const first = openUserdataDatabase(file);
      createPriceCacheStore(first).write('grid_tariff', TARIFF);
      first.close();
      const second = openUserdataDatabase(file);
      expect(createPriceCacheStore(second).read('grid_tariff')).toEqual(TARIFF);
      second.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes a cached value, so a read answers null, including from a fresh store on the same file', () => {
    const { db, store } = open();
    store.write('grid_tariff', TARIFF);
    store.remove('grid_tariff');
    expect(store.read('grid_tariff')).toBeNull();
    expect(createPriceCacheStore(db).read('grid_tariff')).toBeNull();
  });

  it('quarantines a row that does not parse, so it neither lingers nor blocks the next write', () => {
    const { db } = open();
    createPriceCacheStore(db).write('grid_tariff', TARIFF);
    db.prepare("UPDATE price_cache SET value_json = '{not json' WHERE key = 'grid_tariff'").run();
    const store = createPriceCacheStore(db);
    expect(store.read('grid_tariff')).toBeNull();
    expect((db.prepare('SELECT COUNT(*) AS n FROM price_cache').get() as { n: number }).n).toBe(0);
    store.write('grid_tariff', TARIFF);
    expect(createPriceCacheStore(db).read('grid_tariff')).toEqual(TARIFF);
  });
});
