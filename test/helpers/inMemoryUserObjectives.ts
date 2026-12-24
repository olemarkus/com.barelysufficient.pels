// An in-memory user-goal repository with the canonical command contract, so a
// test can seed Smart tasks without the userdata store. Production binds the
// canonical userdata repository (`bindCanonicalUserObjectiveRepository`). As
// there, a write or removal applies only over the slot the caller read, an
// unreadable slot is never removed, rows round-trip through JSON and the stored
// entry normalizer, and a preparation entry is never stored.
import {
  normalizeStoredObjectiveEntry, type ObjectiveForDeviceRead, type UserObjectiveRepository,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { sameJson } from '../../lib/store/jsonRowTable';

export type InMemoryUserObjectives = UserObjectiveRepository & {
  /** Store a goal directly, as a test precondition. A value the store could not hold throws. */
  seed(deviceId: string, entry: StoredObjectiveEntry): void;
  /** Make every read and command answer as an unreadable store until restored. */
  setUnavailable(unavailable: boolean): void;
};

const acceptEntry = (value: unknown): StoredObjectiveEntry | undefined => {
  const entry = normalizeStoredObjectiveEntry(value);
  return entry && entry.preparation === undefined ? entry : undefined;
};

export function createInMemoryUserObjectives(onChange?: () => void): InMemoryUserObjectives {
  const rows = new Map<string, string>();
  let unavailable = false;
  const readGoal = (deviceId: string): ObjectiveForDeviceRead => {
    if (unavailable) return { state: 'unavailable' };
    const row = rows.get(deviceId);
    if (row === undefined) return { state: 'none' };
    const entry = acceptEntry(JSON.parse(row));
    return entry ? { state: 'present', entry } : { state: 'unavailable' };
  };
  const store = (deviceId: string, entry: StoredObjectiveEntry): boolean => {
    const accepted = acceptEntry(JSON.parse(JSON.stringify(entry)));
    if (!accepted) return false;
    rows.set(deviceId, JSON.stringify(accepted));
    return true;
  };
  return {
    readGoal,
    readRoster: () => {
      if (unavailable) return { status: 'unavailable' };
      const objectivesByDeviceId: Record<string, StoredObjectiveEntry> = {};
      for (const deviceId of [...rows.keys()].sort()) {
        const read = readGoal(deviceId);
        if (read.state !== 'present') return { status: 'unavailable' };
        objectivesByDeviceId[deviceId] = read.entry;
      }
      return { status: 'resolved', settings: { objectivesByDeviceId } };
    },
    writeGoal: (deviceId, expected, entry) => {
      if (!sameJson(readGoal(deviceId), expected) || !store(deviceId, entry)) return false;
      onChange?.();
      return true;
    },
    removeGoal: (deviceId, expected) => {
      if (expected.state === 'unavailable' || !sameJson(readGoal(deviceId), expected)) return false;
      rows.delete(deviceId);
      onChange?.();
      return true;
    },
    seed: (deviceId, entry) => {
      if (!store(deviceId, entry)) throw new Error(`The user goal store cannot hold this entry for ${deviceId}`);
    },
    setUnavailable: (next) => { unavailable = next; },
  };
}
