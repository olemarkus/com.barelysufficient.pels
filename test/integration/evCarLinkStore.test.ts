import { describe, expect, it, vi } from 'vitest';
import { createEvCarLinkRepository, createPersistedEvCarLinkAccess } from '../../lib/device/evCarLinkStore';
import {
  EV_CAR_LINK_PRUNE_MAX_AGE_MS,
  EV_CAR_LINK_VERSION,
  recordEvCarLinkSession,
  recordEvCarLinkVote,
  recordEvCarSelfStopSoc,
} from '../../lib/device/evCarLinkSnapshot';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import { captureLogger } from '../utils/loggerCapture';

const NOW = 10 * EV_CAR_LINK_PRUNE_MAX_AGE_MS;

const HISTORY: EvCarLinkSnapshot = {
  version: EV_CAR_LINK_VERSION,
  pairs: { 'car|charger': { votes: 5, lastVotedAtMs: NOW - 1_000 } },
  cars: { car: { stopSocPct: [80, 80], lastObservedAtMs: NOW - 1_000 } },
  sessions: { charger: { carId: 'car', sinceMs: NOW - 2_000 } },
};

const open = () => {
  const db = openUserdataDatabase(IN_MEMORY_DATABASE);
  return { db, repository: createEvCarLinkRepository(db) };
};

const totalChanges = (db: UserdataDatabase): number => (
  (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
);

describe('evCarLinkStore', () => {
  it('answers null while empty, and round-trips a snapshot', () => {
    const { repository } = open();
    expect(repository.read(NOW)).toBeNull();
    repository.write(HISTORY);
    expect(repository.read(NOW)).toEqual(HISTORY);
  });

  it('a vote rewrites the pairs and nothing else', () => {
    const { db, repository } = open();
    const access = createPersistedEvCarLinkAccess(repository, () => NOW);
    access.set(HISTORY);
    const before = totalChanges(db);
    access.set(recordEvCarLinkVote(access.get(), 'car', 'charger', NOW));
    expect(totalChanges(db) - before).toBe(1);
    expect(repository.read(NOW)?.pairs['car|charger'].votes).toBe(6);
  });

  it('writes every change through, so the next boot reads it', () => {
    const { repository } = open();
    const access = createPersistedEvCarLinkAccess(repository, () => NOW);
    access.set(recordEvCarSelfStopSoc(access.get(), 'car', 80, NOW));
    access.set(recordEvCarLinkSession(access.get(), 'charger', { carId: 'car', sinceMs: NOW }));
    expect(createPersistedEvCarLinkAccess(repository, () => NOW).get()).toEqual(access.get());
  });

  it('prunes records past the retention window on read, keeping sessions', () => {
    // Pair records only accumulate through device churn across restarts, so boot
    // is when stale ones appear. Without this the advertised retention never
    // applies and the store grows with every replaced car or charger.
    const { repository } = open();
    repository.write({
      ...HISTORY,
      pairs: { ...HISTORY.pairs, 'old|charger': { votes: 9, lastVotedAtMs: 1 } },
      cars: { ...HISTORY.cars, old: { stopSocPct: [80], lastObservedAtMs: 1 } },
    });
    expect(repository.read(NOW)).toEqual(HISTORY);
  });

  it('deletes a family row that is not a record, and drops the malformed records of one that is', () => {
    const { db, repository } = open();
    repository.write(HISTORY);
    db.prepare("UPDATE ev_car_link_state SET value_json = '[]' WHERE family = 'cars'").run();
    db.prepare("UPDATE ev_car_link_state SET value_json = ? WHERE family = 'pairs'").run(JSON.stringify({
      ...HISTORY.pairs, 'not-a-pair': { votes: 1, lastVotedAtMs: NOW },
    }));
    expect(repository.read(NOW)).toEqual({ ...HISTORY, cars: {} });
    expect((db.prepare('SELECT COUNT(*) AS n FROM ev_car_link_state').get() as { n: number }).n).toBe(2);
  });

  it('keeps a change whose write failed, and writes it with the next one', () => {
    const { repository } = open();
    const access = createPersistedEvCarLinkAccess(repository, () => NOW);
    const capture = captureLogger();
    const write = vi.spyOn(repository, 'write').mockImplementationOnce(() => { throw new Error('disk full'); });
    try {
      access.set(HISTORY);
      expect(capture.findEvent('ev_car_link_persist_failed')).toBeDefined();
    } finally {
      write.mockRestore();
      capture.restore();
    }
    expect(access.get()).toBe(HISTORY);
    expect(repository.read(NOW)).toBeNull();
    access.set(recordEvCarLinkVote(access.get(), 'car', 'charger', NOW));
    expect(repository.read(NOW)).toEqual(access.get());
  });
});
