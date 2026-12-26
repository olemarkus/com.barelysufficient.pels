import type {
  TaskAllocationContext, TaskAllocationRevisionClaim, TaskAllocationRevisionContext,
  TaskAllocationRosterEntry, TaskAllocationTopologyClaim, TaskCapacityContext,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';

const isString = (value: unknown): value is string => typeof value === 'string';
const isNullableString = (value: unknown): value is string | null => value === null || isString(value);
const isNullableNumber = (value: unknown): value is number | null => value === null || isFiniteNumber(value);

function isList<T>(value: unknown, accept: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(accept);
}

function isMonthlyChoice(value: unknown): value is TaskCapacityContext['monthlyChoice'] {
  return value === null || (isUnknownRecord(value) && isFiniteNumber(value.startsAtMs)
    && isFiniteNumber(value.endsAtMs) && value.startsAtMs < value.endsAtMs && isFiniteNumber(value.limitKw));
}

function isCapacity(value: unknown): value is TaskCapacityContext | null {
  return value === null || (isUnknownRecord(value)
    && typeof value.capacityEnabled === 'boolean' && isFiniteNumber(value.limitKw) && isFiniteNumber(value.marginKw)
    && (value.periodMinutes === 15 || value.periodMinutes === 60) && isNullableNumber(value.gridImportLimitKw)
    && isMonthlyChoice(value.monthlyChoice) && isNullableString(value.tariffFingerprint));
}

function isOperating(value: unknown): value is NonNullable<TaskAllocationRevisionContext['operating']> {
  return Array.isArray(value) && value.length === 2 && isFiniteNumber(value[0]) && isNullableString(value[1]);
}

type RosterEntryBase = Record<string, unknown> & Omit<TaskAllocationRosterEntry, 'goalKeys'>;

function isRosterEntryBase(value: unknown): value is RosterEntryBase {
  return isUnknownRecord(value) && isString(value.deviceId) && isFiniteNumber(value.priority)
    && isString(value.objectiveSignature) && isNullableNumber(value.usableEvBatteryKWh);
}

function isRosterEntry(value: unknown): value is TaskAllocationRosterEntry {
  return isRosterEntryBase(value) && isList(value.goalKeys, isString) && value.goalKeys.length > 0;
}

/** Rows saved before every roster entry named its goals hold `groupedGoalKeys`, null for a device with one goal. */
type LegacyRosterEntry = RosterEntryBase & { groupedGoalKeys: string[] | null };

function isLegacyRosterEntry(value: unknown): value is LegacyRosterEntry {
  return isRosterEntryBase(value) && (value.groupedGoalKeys === null || isList(value.groupedGoalKeys, isString));
}

/** Each device's goal keys, as its own saved row's authority names them. */
export type SavedDeviceGoals = ReadonlyMap<string, readonly string[]>;

/**
 * A legacy single goal's key is the one its device's own saved row names now. A row still waiting
 * to plan a changed goal names the old key, and the context then differs from the live one.
 */
function upgradeRosterEntry(
  { groupedGoalKeys, ...entry }: LegacyRosterEntry, saved: SavedDeviceGoals,
): TaskAllocationRosterEntry | undefined {
  const goalKeys = groupedGoalKeys ?? saved.get(entry.deviceId);
  if (groupedGoalKeys === null && goalKeys?.length !== 1) return undefined;
  return goalKeys?.length ? { ...entry, goalKeys } : undefined;
}

function isRevisionClaim(value: unknown): value is TaskAllocationRevisionClaim {
  return Array.isArray(value) && value.length === 4 && isString(value[0]) && isNullableString(value[1])
    && isNullableNumber(value[2]) && isNullableNumber(value[3]);
}

function isTopologyClaim(value: unknown): value is TaskAllocationTopologyClaim {
  return Array.isArray(value) && value.length === 2 && isString(value[0]) && isString(value[1]);
}

function isTypedContext(value: unknown): value is TaskAllocationContext {
  if (!isUnknownRecord(value) || !isCapacity(value.capacity)) return false;
  if (value.kind === 'reviewed') return true;
  if (!(value.operating === null || isOperating(value.operating)) || !isList(value.roster, isRosterEntry)) return false;
  return (value.kind === 'revision' && isList(value.higherClaims, isRevisionClaim))
    || (value.kind === 'topology' && isList(value.higherClaims, isTopologyClaim));
}

/**
 * A context saved in the legacy roster shape takes its goal keys from the saved rows. When one
 * cannot be found, the context keeps only its capacity policy, as a review marker. Any other
 * value is returned as it is.
 */
export function upgradeLegacyContext(raw: unknown, saved: SavedDeviceGoals): unknown {
  if (!isUnknownRecord(raw) || !isList(raw.roster, isLegacyRosterEntry) || raw.roster.length === 0) return raw;
  const roster = raw.roster.map((entry) => upgradeRosterEntry(entry, saved));
  if (roster.every((entry) => entry !== undefined)) return { ...raw, roster };
  return isTypedContext({ ...raw, roster: [] }) ? { kind: 'reviewed', capacity: raw.capacity } : raw;
}

/** Validate typed context only as plans reenter from storage; anything else carries no context. */
export function readStoredTaskAllocationContext(raw: unknown): TaskAllocationContext | undefined {
  return isTypedContext(raw) ? raw : undefined;
}
