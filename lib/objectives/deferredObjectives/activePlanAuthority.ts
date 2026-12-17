import type { DeferredObjectiveActivePlanV1 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import type { DeviceAction, DevicePlanAuthority } from './deviceCommitment';

const isKey = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function isActionSpan(value: Record<string, unknown>): boolean {
  const { startMs, endMs, physicalSpanStartMs, keepCharging } = value;
  return isKey(value.sourceBucketId) && isFiniteNumber(startMs) && isFiniteNumber(endMs)
    && startMs < endMs && (keepCharging === undefined || keepCharging === true)
    && (physicalSpanStartMs === undefined || (isFiniteNumber(physicalSpanStartMs) && physicalSpanStartMs <= startMs));
}

function isAction(value: unknown, goalCount: number): value is DeviceAction {
  if (!isUnknownRecord(value) || !isActionSpan(value)
    || !isFiniteNumber(value.plannedKWh) || value.plannedKWh < 0
    || !isFiniteNumber(value.plannedAdmissionPowerKw)) return false;
  const { sponsor } = value;
  if (value.plannedKWh === 0) return value.plannedAdmissionPowerKw === 0
    && value.stepId === undefined && sponsor === undefined;
  return value.plannedAdmissionPowerKw > 0 && isKey(value.stepId)
    && typeof sponsor === 'number' && Number.isSafeInteger(sponsor) && sponsor >= 0 && sponsor < goalCount;
}

type Revision = NonNullable<DeferredObjectiveActivePlanV1['latest']>;

function matchesHours(action: DeviceAction, latest: Revision, index: number): boolean {
  const hour = latest.hours[index];
  return hour !== undefined && action.startMs === hour.startsAtMs
    && hour.coversFromMs === undefined && action.endMs === hour.endsAtMs
    && action.plannedKWh === hour.plannedKWh && action.keepCharging === hour.keepCharging
    && action.plannedAdmissionPowerKw === (hour.plannedAdmissionPowerKw ?? 0);
}

function matchesSegment(action: DeviceAction, latest: Revision, index: number): boolean {
  const segment = latest.reservationSegments?.[index];
  return segment !== undefined && action.startMs === segment.startMs && action.endMs === segment.endMs
    && action.plannedKWh === segment.plannedKWh && action.sourceBucketId === segment.sourceBucketId
    && action.plannedAdmissionPowerKw === segment.plannedAdmissionPowerKw;
}

function matchesSchedule(
  actions: readonly DeviceAction[], latest: Revision, deadlineAtMs: number,
): boolean {
  if (actions.length !== latest.hours.length || latest.reservationSegments === undefined) return false;
  let previousEnd = 0;
  let segmentIndex = 0;
  for (const [index, action] of actions.entries()) {
    if (action.startMs < previousEnd || action.endMs > deadlineAtMs
      || !matchesHours(action, latest, index)) return false;
    if (action.plannedKWh > 0 && !matchesSegment(action, latest, segmentIndex++)) return false;
    previousEnd = action.endMs;
  }
  return segmentIndex === latest.reservationSegments.length;
}

function isGoalList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isKey) && new Set(value).size === value.length;
}

/** Invalid evidence never destroys a readable display record, or becomes legacy control authority. */
export function readDeviceAuthority(
  raw: unknown, plan: DeferredObjectiveActivePlanV1,
): DevicePlanAuthority | undefined {
  const { latest } = plan;
  if (!latest || plan.pending || !plan.commitment || !isUnknownRecord(raw)
    || raw.version !== 1 || raw.deviceId !== plan.deviceId
    || raw.revision !== latest.revision || raw.revisedAtMs !== latest.revisedAtMs
    || !isKey(raw.context) || raw.context !== latest.allocationContextSignature
    || !isGoalList(raw.goals) || !Array.isArray(raw.actions)) return undefined;
  const { goals, actions } = raw;
  if (!actions.every((action) => isAction(action, goals.length))
    || !matchesSchedule(actions, latest, plan.deadlineAtMs)) return undefined;
  return {
    version: 1, deviceId: plan.deviceId, revision: latest.revision, revisedAtMs: latest.revisedAtMs,
    context: raw.context, goals, actions,
  };
}
