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

function isRosterEntry(value: unknown): value is TaskAllocationRosterEntry {
  return isUnknownRecord(value) && isString(value.deviceId) && isFiniteNumber(value.priority)
    && isString(value.objectiveSignature) && (value.groupedGoalKeys === null || isList(value.groupedGoalKeys, isString))
    && isNullableNumber(value.usableEvBatteryKWh);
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

/** Validate typed context only as plans reenter from storage; anything else carries no context. */
export function readStoredTaskAllocationContext(raw: unknown): TaskAllocationContext | undefined {
  return isTypedContext(raw) ? raw : undefined;
}
