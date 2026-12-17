import { createHash } from 'node:crypto';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { createJsonRowAccess, type RetainedJsonRow } from '../../store/jsonRowTable';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import type { StoredObjectiveEntry } from './goalIdentity';
import { normalizeStoredObjectiveEntry } from './objectiveStore';

export type UserGoalImportReceipt =
  | { kind: 'stamped'; sourceFingerprint: string }
  | { kind: 'migration'; sourceFingerprint: string; firstImportedAtMs: number };

/** A private per-device row. It carries no preparation or delivered energy. */
export type ImportedUserGoal = {
  version: 1;
  entry: StoredObjectiveEntry;
  receipt: UserGoalImportReceipt;
};

export type UserGoalRead = RetainedJsonRow<ImportedUserGoal> | { kind: 'absent' };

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
  const validStart = firstImportedAtMs < entry.deadlineAtMs
    ? stamp?.id === migratedUserGoalId(sourceFingerprint) && stamp.revision === 1
      && stamp.startsAtMs === firstImportedAtMs
    : stamp === undefined;
  return validStart ? { kind, sourceFingerprint, firstImportedAtMs } : undefined;
}

function parseImportedUserGoal(raw: unknown, deviceId: string): ImportedUserGoal | undefined {
  if (!isUnknownRecord(raw) || raw.version !== 1) return undefined;
  const entry = parseUserGoalEntry(raw.entry);
  if (!entry) return undefined;
  const receipt = parseImportReceipt(deviceId, entry, raw.receipt);
  return receipt ? { version: 1, entry, receipt } : undefined;
}

export type UserGoalRosterRead =
  | { kind: 'present'; byDeviceId: ReadonlyMap<string, ImportedUserGoal> }
  | { kind: 'unavailable' };

export function createUserGoalStore(db: UserdataDatabase) {
  const rows = createJsonRowAccess(db, 'user_goals', ['device_id', 'value_json'], parseImportedUserGoal);
  return {
    read: (deviceId: string): UserGoalRead => {
      try {
        return rows.readRetained(deviceId);
      } catch {
        return { kind: 'unavailable' };
      }
    },
    readAll: (): UserGoalRosterRead => {
      try {
        const accepted = new Map<string, ImportedUserGoal>();
        for (const [deviceId, row] of rows.readAllRetained()) {
          if (row.kind === 'unavailable') return { kind: 'unavailable' };
          accepted.set(deviceId, row.value);
        }
        return { kind: 'present', byDeviceId: accepted };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    writeImport: rows.upsert,
    remove: rows.remove,
  };
}
