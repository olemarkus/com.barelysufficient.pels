import type {
  TaskAllocationContext, TaskAllocationRevisionClaim, TaskAllocationRevisionContext,
  TaskAllocationRosterEntry, TaskAllocationTopologyClaim, TaskCapacityContext,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';

const isString = (value: unknown): value is string => typeof value === 'string';
const isNullableString = (value: unknown): value is string | null => value === null || isString(value);
const isNullableNumber = (value: unknown): value is number | null => value === null || isFiniteNumber(value);

const isArray = (value: unknown): value is unknown[] => Array.isArray(value);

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

function parseJson(value: unknown): unknown {
  if (!isString(value)) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function readLegacyCapacity(value: unknown): TaskCapacityContext | undefined {
  const fields: unknown = parseJson(value);
  if (!isArray(fields) || fields.length !== 9) return undefined;
  const [capacityEnabled, limitKw, marginKw, periodMinutes, gridImportLimitKw,
    startsAtMs, endsAtMs, monthlyLimitKw, tariffFingerprint]: unknown[] = fields;
  const capacity = {
    capacityEnabled, limitKw, marginKw, periodMinutes, gridImportLimitKw, tariffFingerprint,
    monthlyChoice: startsAtMs === null && endsAtMs === null && monthlyLimitKw === null
      ? null : { startsAtMs, endsAtMs, limitKw: monthlyLimitKw },
  };
  return isCapacity(capacity) ? capacity : undefined;
}

function readLegacyRosterEntry(value: unknown): TaskAllocationRosterEntry | undefined {
  if (!isArray(value) || value.length < 3 || value.length > 5) return undefined;
  const [deviceId, priority, objectiveSignature, fourth, fifth]: unknown[] = value;
  const groupedGoalKeys = isList(fourth, isString) ? fourth : null;
  if (value.length === 4 && groupedGoalKeys === null && !isFiniteNumber(fourth)) return undefined;
  if (value.length === 5 && (groupedGoalKeys === null || !isFiniteNumber(fifth))) return undefined;
  const entry = {
    deviceId, priority, objectiveSignature, groupedGoalKeys,
    usableEvBatteryKWh: (groupedGoalKeys === null ? fourth : fifth) ?? null,
  };
  return isRosterEntry(entry) ? entry : undefined;
}

function readLegacyPrefix(raw: unknown) {
  const value = parseJson(raw);
  if (!Array.isArray(value)) return undefined;
  const rows: unknown[] = value.slice();
  const first = rows[0];
  const operating = isOperating(first) ? first : null;
  const policyIndex = operating === null ? 0 : 1;
  const policy = rows[policyIndex];
  const hasPolicy = Array.isArray(policy) && policy.length === 2 && policy[0] === 'tariff_capacity';
  const capacity = hasPolicy ? readLegacyCapacity(policy[1]) : null;
  if (capacity === undefined) return undefined;
  const roster = rows.slice(hasPolicy ? policyIndex + 1 : policyIndex).map(readLegacyRosterEntry);
  return roster.every((entry) => entry !== undefined) ? { operating, capacity, roster } : undefined;
}

function readLegacyContext(value: unknown): TaskAllocationContext | undefined {
  const envelope = parseJson(value);
  if (!isArray(envelope) || envelope.length !== 2) return undefined;
  const [key, claims]: unknown[] = envelope;
  if (key === 'reviewed') {
    const reviewed = parseJson(claims);
    const prefix = Array.isArray(reviewed) && readLegacyPrefix(reviewed[0]);
    return prefix ? { kind: 'reviewed', capacity: prefix.capacity } : undefined;
  }
  const prefix = readLegacyPrefix(key);
  if (!prefix) return undefined;
  if (isList(claims, isRevisionClaim)) return { ...prefix, kind: 'revision', higherClaims: claims };
  if (isList(claims, isTopologyClaim)) return { ...prefix, kind: 'topology', higherClaims: claims };
  return undefined;
}

/** Interpret old signatures and validate typed context only as plans reenter from storage. */
export function readStoredTaskAllocationContext(raw: unknown): TaskAllocationContext | undefined {
  if (isString(raw)) return readLegacyContext(raw);
  return isTypedContext(raw) ? raw : undefined;
}
