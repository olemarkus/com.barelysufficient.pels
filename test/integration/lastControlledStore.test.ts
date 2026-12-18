import { describe, expect, it } from 'vitest';
import { ActuationRecord } from '../../lib/executor/actuationRecord';
import { createLastControlledRepository, createLastControlledStore } from '../../lib/plan/lastControlledStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, repository: createLastControlledRepository(db) };
};

const totalChanges = (db: UserdataDatabase): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

describe('lastControlledRepository', () => {
  it('reads empty for a home it holds nothing for, and keeps each home apart', () => {
    const { repository } = open();
    expect(repository.read('main')).toEqual({});
    repository.write('main', { 'dev-1': 100 });
    repository.write('h_a', { 'dev-2': 200 });
    expect(repository.read('main')).toEqual({ 'dev-1': 100 });
    expect(repository.read('h_a')).toEqual({ 'dev-2': 200 });
  });

  it('writes only the devices that changed, even when handed the same mutated map', () => {
    // The executor persists the one map it keeps stamping.
    const { db, repository } = open();
    const live: Record<string, number> = { 'dev-1': 100, 'dev-2': 200, 'dev-3': 300 };
    repository.write('main', live);
    const before = totalChanges(db);
    live['dev-2'] = 250;
    repository.write('main', live);
    expect(totalChanges(db) - before).toBe(1);
    repository.write('main', live);
    expect(totalChanges(db) - before).toBe(1);
    expect(createLastControlledRepository(db).read('main')).toEqual({ 'dev-1': 100, 'dev-2': 250, 'dev-3': 300 });
  });

  it('drops a device the map no longer holds', () => {
    const { db, repository } = open();
    repository.write('main', { 'dev-1': 100, 'dev-2': 200 });
    repository.write('main', { 'dev-1': 100 });
    expect(createLastControlledRepository(db).read('main')).toEqual({ 'dev-1': 100 });
  });
});

describe('lastControlledStore', () => {
  it('hydrates each home from its own rows and writes them back apart', () => {
    const { repository } = open();
    repository.write('main', { 'dev-1': 100 });
    const store = createLastControlledStore(repository);
    const hydrated = (homeId: string): ActuationRecord => {
      const actuation = new ActuationRecord();
      store.hydrate(homeId, actuation);
      return actuation;
    };
    expect(hydrated('main').lastDeviceControlledMs).toEqual({ 'dev-1': 100 });
    expect(hydrated('h_a').lastDeviceControlledMs).toEqual({});
    store.write('h_a', { 'dev-2': 200 });
    expect(repository.read('main')).toEqual({ 'dev-1': 100 });
    expect(repository.read('h_a')).toEqual({ 'dev-2': 200 });
  });
});
