import { createHash } from 'node:crypto';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { createJsonRowAccess, sameJson, type RetainedJsonRow } from '../../store/jsonRowTable';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import { buildObjectiveSignatureForEntry } from './activePlanSignature';
import { goalRunFor } from './goalRun';
import { isSameGoalObligation, type StoredObjectiveEntry } from './goalIdentity';
import {
  normalizeStoredObjectiveEntry, type DeferredObjectiveRosterRead, type ObjectiveForDeviceRead,
  type UserObjectiveRepository,
} from './objectiveStore';

export type UserGoalImportReceipt =
  | { kind: 'stamped'; sourceFingerprint: string }
  | { kind: 'migration'; sourceFingerprint: string; firstImportedAtMs: number };

/** A private per-device row. It carries no preparation or delivered energy. */
export type ImportedUserGoal = {
  version: 1;
  entry: StoredObjectiveEntry;
  receipt: UserGoalImportReceipt;
};

type NativeUserGoal = {
  version: 1;
  kind: 'native';
  deviceId: string;
  entry: StoredObjectiveEntry;
  carriedImport?: ImportedUserGoal;
};

type UserGoalRecord = ImportedUserGoal | NativeUserGoal;

export type UserGoalRead = RetainedJsonRow<UserGoalRecord> | { kind: 'absent' };

const isFingerprint = (value: unknown): value is string => (
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
);

export const migratedUserGoalId = (sourceFingerprint: string): string => `legacy:${sourceFingerprint}`;

export function legacyGoalFingerprint(deviceId: string, entry: StoredObjectiveEntry): string {
  return createHash('sha256').update(JSON.stringify([deviceId, entry])).digest('hex');
}

function parseUserGoalEntry(raw: unknown): StoredObjectiveEntry | undefined {
  if (!isUnknownRecord(raw)) return undefined;
  const entry = normalizeStoredObjectiveEntry(raw);
  if (!entry || entry.preparation !== undefined) return undefined;
  return Object.hasOwn(raw, 'goalIdentity') && entry.goalIdentity === undefined ? undefined : entry;
}

function parseImportReceipt(
  deviceId: string, entry: StoredObjectiveEntry, raw: unknown,
): UserGoalImportReceipt | undefined {
  if (!isUnknownRecord(raw)) return undefined;
  const { kind, sourceFingerprint, firstImportedAtMs } = raw;
  if (!isFingerprint(sourceFingerprint)) return undefined;
  const { goalIdentity: stamp, ...legacy } = entry;
  if (kind === 'stamped') {
    return stamp && legacyGoalFingerprint(deviceId, entry) === sourceFingerprint
      ? { kind, sourceFingerprint } : undefined;
  }
  if (kind !== 'migration' || !isFiniteNumber(firstImportedAtMs) || firstImportedAtMs < 0
    || legacyGoalFingerprint(deviceId, legacy) !== sourceFingerprint) return undefined;
  return hasValidImportedStart(entry, sourceFingerprint, firstImportedAtMs)
    ? { kind, sourceFingerprint, firstImportedAtMs } : undefined;
}

function hasValidImportedStart(
  entry: StoredObjectiveEntry, sourceFingerprint: string, firstImportedAtMs: number,
): boolean {
  const stamp = entry.goalIdentity;
  if (firstImportedAtMs >= entry.deadlineAtMs) return stamp === undefined;
  return stamp?.id === migratedUserGoalId(sourceFingerprint) && stamp.revision === 1
    && stamp.startsAtMs === firstImportedAtMs
    && (stamp.legacyEnergyCredit === undefined || entry.kind === 'energy');
}

function parseImportedUserGoal(raw: unknown, deviceId: string): ImportedUserGoal | undefined {
  if (!isUnknownRecord(raw) || raw.version !== 1) return undefined;
  const entry = parseUserGoalEntry(raw.entry);
  if (!entry) return undefined;
  const receipt = parseImportReceipt(deviceId, entry, raw.receipt);
  return receipt ? { version: 1, entry, receipt } : undefined;
}

function matchesImportObligation(imported: ImportedUserGoal, entry: StoredObjectiveEntry): boolean {
  const prior = imported.entry.goalIdentity;
  const next = entry.goalIdentity;
  return isSameGoalObligation(imported.entry, entry)
    && next?.id === prior?.id && next?.startsAtMs === prior?.startsAtMs
    && sameJson(next?.legacyEnergyCredit, prior?.legacyEnergyCredit)
    && (prior === undefined || (next !== undefined && next.revision >= prior.revision));
}

function hasValidNativeProvenance(entry: StoredObjectiveEntry, carriedImport: ImportedUserGoal | undefined): boolean {
  if (!entry.goalIdentity) return carriedImport !== undefined && !entry.enabled;
  return entry.goalIdentity.legacyEnergyCredit === undefined || carriedImport !== undefined;
}

function parseUserGoalRecord(raw: unknown, deviceId: string): UserGoalRecord | undefined {
  if (!isUnknownRecord(raw) || !Object.hasOwn(raw, 'kind')) return parseImportedUserGoal(raw, deviceId);
  if (raw.version !== 1 || raw.kind !== 'native' || raw.deviceId !== deviceId) return undefined;
  const entry = parseUserGoalEntry(raw.entry);
  if (!entry) return undefined;
  const carriedImport = parseImportedUserGoal(raw.carriedImport, deviceId);
  if (Object.hasOwn(raw, 'carriedImport') && (!carriedImport || !matchesImportObligation(carriedImport, entry))) {
    return undefined;
  }
  if (!hasValidNativeProvenance(entry, carriedImport)) return undefined;
  return { version: 1, kind: 'native', deviceId, entry, ...(carriedImport ? { carriedImport } : {}) };
}

export type UserGoalRosterRead =
  | { kind: 'present'; byDeviceId: ReadonlyMap<string, UserGoalRecord> }
  | { kind: 'unavailable' };

/** A command may use only an accepted per-device read as its comparison value. */
export type ExpectedUserGoalRead = Exclude<ObjectiveForDeviceRead, { state: 'unavailable' }>;
export type UserGoalMutation = 'applied' | 'conflict' | 'unavailable' | 'invalid';

export type CanonicalUserGoals = {
  readGoal(deviceId: string): ObjectiveForDeviceRead;
  readRoster(): DeferredObjectiveRosterRead;
  compareWrite(deviceId: string, expected: ExpectedUserGoalRead, entry: StoredObjectiveEntry): UserGoalMutation;
  compareRemove(deviceId: string, expected: ExpectedUserGoalRead): UserGoalMutation;
};

function slotRead(read: UserGoalRead): ObjectiveForDeviceRead {
  if (read.kind === 'present') return { state: 'present', entry: read.value.entry };
  return { state: read.kind === 'absent' ? 'none' : 'unavailable' };
}

function preservesRevision(previous: StoredObjectiveEntry, next: StoredObjectiveEntry): boolean {
  const oldStamp = previous.goalIdentity;
  const stamp = next.goalIdentity;
  if (!oldStamp || !stamp || oldStamp.id !== stamp.id) return true;
  if (oldStamp.startsAtMs !== stamp.startsAtMs || !sameJson(oldStamp.legacyEnergyCredit, stamp.legacyEnergyCredit)
    || !isSameGoalObligation(previous, next)) return false;
  if (stamp.revision !== oldStamp.revision) return stamp.revision > oldStamp.revision;
  return previous.enabled === next.enabled
    && buildObjectiveSignatureForEntry(previous, 'unknown') === buildObjectiveSignatureForEntry(next, 'unknown');
}

function carriedImportFor(previous: UserGoalRead, entry: StoredObjectiveEntry): ImportedUserGoal | undefined {
  if (previous.kind !== 'present') return undefined;
  const row = previous.value;
  const original = 'kind' in row ? row.carriedImport : row;
  return original && matchesImportObligation(original, entry) ? original : undefined;
}

function readImportedHistoryCutover(row: UserGoalRecord | undefined): number | undefined {
  if (!row) return undefined;
  const original = 'kind' in row ? row.carriedImport : row;
  if (original?.receipt.kind !== 'migration' || !original.entry.enabled) return undefined;
  const run = goalRunFor(row.entry);
  return run && run.historyRunId === goalRunFor(original.entry)?.historyRunId
    ? original.receipt.firstImportedAtMs : undefined;
}

const TABLE = 'user_goals';

export function userGoalTableExists(db: UserdataDatabase): boolean {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?").get(TABLE) !== undefined;
}

export function createUserGoalStore(db: UserdataDatabase) {
  const rows = createJsonRowAccess(db, TABLE, ['device_id', 'value_json'], parseUserGoalRecord);
  const read = (deviceId: string): UserGoalRead => {
    try {
      return rows.readRetained(deviceId);
    } catch {
      return { kind: 'unavailable' };
    }
  };
  const readAll = (): UserGoalRosterRead => {
    try {
      const accepted = new Map<string, UserGoalRecord>();
      for (const [deviceId, row] of rows.readAllRetained()) {
        if (row.kind === 'unavailable') return { kind: 'unavailable' };
        accepted.set(deviceId, row.value);
      }
      return { kind: 'present', byDeviceId: accepted };
    } catch {
      return { kind: 'unavailable' };
    }
  };
  const compare = (
    deviceId: string, expected: ExpectedUserGoalRead, change: (previous: UserGoalRead) => UserGoalMutation,
  ): UserGoalMutation => {
    try {
      return db.durableTransaction(() => {
        const previous = read(deviceId);
        if (previous.kind === 'unavailable') return 'unavailable';
        if (!sameJson(slotRead(previous), expected)) return 'conflict';
        return change(previous);
      });
    } catch {
      return 'unavailable';
    }
  };
  const canonical: CanonicalUserGoals = {
    readGoal: (deviceId) => slotRead(read(deviceId)),
    readRoster: () => {
      const roster = readAll();
      if (roster.kind === 'unavailable') return { status: 'unavailable' };
      return {
        status: 'resolved',
        settings: {
          objectivesByDeviceId: Object.fromEntries(
            [...roster.byDeviceId].map(([deviceId, row]) => [deviceId, row.entry]),
          ),
        },
        readImportedHistoryCutover: (deviceId) => readImportedHistoryCutover(roster.byDeviceId.get(deviceId)),
      };
    },
    compareWrite: (deviceId, expected, requested) => {
      const entry = parseUserGoalEntry(requested);
      if (!entry) return 'invalid';
      return compare(deviceId, expected, (previous) => {
        if (previous.kind === 'present') {
          if (sameJson(previous.value.entry, entry)) return 'applied';
          if (!preservesRevision(previous.value.entry, entry)) return 'invalid';
        }
        const carriedImport = carriedImportFor(previous, entry);
        if (!hasValidNativeProvenance(entry, carriedImport)) return 'invalid';
        rows.upsert(deviceId, {
          version: 1, kind: 'native', deviceId, entry, ...(carriedImport ? { carriedImport } : {}),
        });
        return 'applied';
      });
    },
    compareRemove: (deviceId, expected) => compare(deviceId, expected, (previous) => {
      if (previous.kind === 'present') rows.remove(deviceId);
      return 'applied';
    }),
  };
  return { read, readAll, writeImport: rows.upsert, remove: rows.remove, canonical };
}

/** The canonical repository has one independent user goal per device. */
export function bindCanonicalUserObjectiveRepository(
  goals: CanonicalUserGoals, publish: () => void,
): UserObjectiveRepository {
  const repository: UserObjectiveRepository = {
    readGoal: (deviceId) => goals.readGoal(deviceId),
    readRoster: () => goals.readRoster(),
    editGoal: (deviceId, slot) => ({
      standing: slot.state === 'present' ? slot.entry.rescue : undefined,
      replace: (entry: StoredObjectiveEntry) => repository.writeGoal(deviceId, slot, entry),
      clear: () => repository.removeGoal(deviceId, slot),
    }),
    writeGoal: (deviceId, expected, entry) => {
      if (goals.compareWrite(deviceId, expected, entry) !== 'applied') return false;
      publish();
      return true;
    },
    removeGoal: (deviceId, expected) => {
      if (expected.state === 'unavailable' || goals.compareRemove(deviceId, expected) !== 'applied') return false;
      publish();
      return true;
    },
  };
  return repository;
}
