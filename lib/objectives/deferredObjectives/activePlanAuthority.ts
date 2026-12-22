import { readStoredTaskAllocationContext } from './storedTaskAllocationContext';
import { sameTaskAllocationContext } from './taskCapacityContext';
import type { DeferredObjectiveActivePlanV1 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { readGoalIdentity } from './goalIdentity';
import { NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import { taskPermissionsForObjective } from './taskEvaluationProducer';
import type {
  CommittedGoalProjection, CommittedUserProjection, DeviceAction, DevicePlanAuthority,
} from './deviceCommitment';

const isKey = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function isActionSpan(
  value: Record<string, unknown>,
): value is Record<string, unknown> & { startMs: number; endMs: number } {
  const { startMs, endMs, physicalSpanStartMs, keepCharging } = value;
  return isKey(value.sourceBucketId) && isFiniteNumber(startMs) && isFiniteNumber(endMs)
    && startMs < endMs && (keepCharging === undefined || keepCharging === true)
    && (physicalSpanStartMs === undefined || (isFiniteNumber(physicalSpanStartMs) && physicalSpanStartMs <= startMs));
}

type ActionGoal = {
  id: string;
  startsAtMs: number;
  deadlineAtMs: number;
  target: NonNullable<DeviceAction['target']>;
  permissions: TaskEvaluation['permissions'];
};

const readTuple = (raw: unknown): readonly unknown[] => {
  if (typeof raw !== 'string') return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

const readMode = (mode: unknown) => mode === 'always' || mode === 'at_risk' ? mode : undefined;

function readTarget(kind: unknown, targetC: unknown): ActionGoal['target'] | undefined {
  if (kind === 'energy') return { kind };
  return kind === 'temperature' && isFiniteNumber(targetC) ? { kind, targetC } : undefined;
}

/** Decode only the bounds needed for private evidence. Compatibility still requires
 * the complete canonical key, including the exact revision and origin. */
function readActionGoal(key: string | undefined): ActionGoal | undefined {
  const [id, revision, start, signature] = readTuple(key);
  const fields = readTuple(signature);
  const [kind, targetC, , deadlineAtMs] = fields;
  if (!isFiniteNumber(deadlineAtMs)) return undefined;
  const identity = readGoalIdentity({ version: 1, id, revision, startsAtMs: start }, deadlineAtMs);
  if (!identity) return undefined;
  const target = readTarget(kind, targetC);
  if (!target) return undefined;
  const tail = fields.at(-1);
  const permissions = Array.isArray(tail) && tail[0] === 'rescue' ? taskPermissionsForObjective({
    rescue: {
      exemptFromBudget: readMode(tail[1]), limitLowerPriorityDevices: readMode(tail[2]),
      pauseLowerPriorityDevices: readMode(tail[3]),
    },
  }) : NO_TASK_PERMISSIONS;
  return { id: identity.id, startsAtMs: identity.startsAtMs, deadlineAtMs, target, permissions };
}

function matchesPermissions(raw: Record<string, unknown>, expected: TaskEvaluation['permissions']): boolean {
  return raw.budgetExempt === expected.budgetExempt && raw.limitLowerPriority === expected.limitLowerPriority
    && raw.pauseLowerPriority === expected.pauseLowerPriority;
}

function matchesActionGoal(
  action: Record<string, unknown>, startMs: number, endMs: number, goals: readonly ActionGoal[],
): boolean {
  const { sponsor, target, permissions } = action;
  if (!isUnknownRecord(target) || !isUnknownRecord(permissions)) return false;
  const covers = (goal: ActionGoal) => startMs >= goal.startsAtMs && endMs <= goal.deadlineAtMs
    && goal.target.kind === target.kind && (goal.target.kind === 'energy' || goal.target.targetC === target.targetC);
  if (matchesPermissions(permissions, NO_TASK_PERMISSIONS)) return sponsor === undefined && goals.some(covers);
  if (typeof sponsor !== 'number' || !Number.isSafeInteger(sponsor)) return false;
  const goal = goals[sponsor];
  return goal !== undefined && covers(goal) && matchesPermissions(permissions, goal.permissions);
}

function isSingletonAction(value: Record<string, unknown>): boolean {
  if (value.target !== undefined || value.permissions !== undefined) return false;
  if (value.plannedKWh === 0) return value.plannedAdmissionPowerKw === 0
    && value.stepId === undefined && value.sponsor === undefined;
  return value.sponsor === 0;
}

function isAction(value: unknown, goals: readonly ActionGoal[]): value is DeviceAction {
  if (!isUnknownRecord(value) || !isActionSpan(value)
    || !isFiniteNumber(value.plannedKWh) || value.plannedKWh < 0
    || !isFiniteNumber(value.plannedAdmissionPowerKw)) return false;
  if (value.plannedKWh > 0 && (value.plannedAdmissionPowerKw <= 0 || !isKey(value.stepId))) return false;
  if (goals.length === 0) return isSingletonAction(value);
  const keepsWarm = value.plannedKWh === 0;
  if (keepsWarm && (value.plannedAdmissionPowerKw !== 0 || value.stepId !== undefined
    || value.sponsor !== undefined)) return false;
  return value.keepCharging === undefined
    && matchesActionGoal(value, value.startMs, value.endMs, goals);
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

function hasValidActions(actions: unknown, goals: string[]): actions is DeviceAction[] {
  if (!Array.isArray(actions)) return false;
  const bounds = goals.length > 1 ? goals.map(readActionGoal) : [];
  return bounds.every((goal) => goal !== undefined)
    && bounds.every((goal, index) => index === 0 || goal.id > bounds[index - 1]!.id)
    && actions.every((action) => isAction(action, bounds));
}

function isGoalStatus(value: unknown): value is CommittedGoalProjection['planStatus'] {
  return value === 'on_track' || value === 'at_risk' || value === 'cannot_meet' || value === 'satisfied';
}

/** A broken view is discarded independently of the validated physical commitment. */
function readGoalProjection(
  value: unknown, goals: readonly string[], actions: readonly DeviceAction[],
): CommittedGoalProjection | undefined {
  if (!isUnknownRecord(value) || goals.length < 2) return undefined;
  const { goalIndex, actionIndices, planStatus } = value;
  if (typeof goalIndex !== 'number' || !Number.isSafeInteger(goalIndex) || !isGoalStatus(planStatus)) return undefined;
  const goal = readActionGoal(goals[goalIndex]);
  if (!goal || !Array.isArray(actionIndices)) return undefined;
  const indices = actions.flatMap((action, index) => (
    action.endMs <= goal.deadlineAtMs && (goal.target.kind === 'temperature' || action.startMs >= goal.startsAtMs)
      ? [index] : []
  ));
  if (indices.length !== actionIndices.length || indices.some((index, i) => index !== actionIndices[i])) {
    return undefined;
  }
  return { goalIndex, actionIndices: indices, planStatus };
}

function readUserProjection(
  value: unknown, goals: readonly string[], actions: readonly DeviceAction[],
): CommittedUserProjection | undefined {
  if (!isUnknownRecord(value)) return undefined;
  const { historyRunId, energyNeededKWh, energyExpectedKWh } = value;
  if (!isKey(historyRunId) || !isFiniteNumber(energyNeededKWh) || !isFiniteNumber(energyExpectedKWh)
    || energyExpectedKWh < 0 || energyNeededKWh < energyExpectedKWh) return undefined;
  const goal = readGoalProjection(value, goals, actions);
  return goal && { ...goal, historyRunId, energyNeededKWh, energyExpectedKWh };
}

const readOptimality = (value: unknown) => value === 'exact' || value === 'bounded' ? value : undefined;

function readPreparationProjections(raw: unknown, goals: readonly string[], actions: readonly DeviceAction[]) {
  return Array.isArray(raw)
    ? raw.flatMap((value: unknown) => readGoalProjection(value, goals, actions) ?? [])
    : undefined;
}

/** Invalid evidence never destroys a readable display record, or becomes legacy control authority. */
export function readDeviceAuthority(
  raw: unknown, plan: DeferredObjectiveActivePlanV1,
): DevicePlanAuthority | undefined {
  const { latest } = plan;
  if (!latest || plan.pending || !plan.commitment || !isUnknownRecord(raw)
    || raw.version !== 1 || raw.deviceId !== plan.deviceId
    || raw.revision !== latest.revision || raw.revisedAtMs !== latest.revisedAtMs
    || !isGoalList(raw.goals)) return undefined;
  const { allocationContext: context } = latest;
  const savedContext = readStoredTaskAllocationContext(raw.context);
  if (context?.kind !== 'revision' || !sameTaskAllocationContext(context, savedContext)) {
    return undefined;
  }
  const { goals, actions } = raw;
  if (!hasValidActions(actions, goals) || !matchesSchedule(actions, latest, plan.deadlineAtMs)) return undefined;
  const userProjection = readUserProjection(raw.userProjection, goals, actions);
  const preparationProjections = readPreparationProjections(raw.preparationProjections, goals, actions);
  const optimality = readOptimality(raw.optimality);
  return {
    version: 1, deviceId: plan.deviceId, revision: latest.revision, revisedAtMs: latest.revisedAtMs,
    context, goals, actions, optimality, userProjection, preparationProjections,
  };
}
