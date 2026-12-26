import { readStoredTaskAllocationContext } from './storedTaskAllocationContext';
import { sameTaskAllocationContext } from './taskCapacityContext';
import type { DeferredObjectiveActivePlanV1 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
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

/** What an action's validity needs from one goal key: its window, the level a target can name, and its grants. */
type ActionGoal = {
  id: string | undefined;
  startsAtMs: number;
  deadlineAtMs: number;
  /** The temperature a saved target can name. A goal of another kind has none and still bounds its actions. */
  targetC: number | undefined;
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

/**
 * Decode only the bounds an action needs from a `planningGoalKey`. Compatibility still
 * requires the complete canonical key, including the exact revision and origin. A goal
 * without identity has a null head, and its window opens at 0 as the writer's does.
 */
function readActionGoal(key: string | undefined): ActionGoal | undefined {
  const [id, , start, signature] = readTuple(key);
  const fields = readTuple(signature);
  // Every kind's signature holds its deadline in slot 3; a temperature goal holds its target in slot 1.
  const [kind, targetC, , deadlineAtMs] = fields;
  const startsAtMs = start === null ? 0 : start;
  if (!isFiniteNumber(deadlineAtMs) || !isFiniteNumber(startsAtMs)) return undefined;
  const tail = fields.at(-1);
  const permissions = Array.isArray(tail) && tail[0] === 'rescue' ? taskPermissionsForObjective({
    rescue: {
      exemptFromBudget: readMode(tail[1]), limitLowerPriorityDevices: readMode(tail[2]),
      pauseLowerPriorityDevices: readMode(tail[3]),
    },
  }) : NO_TASK_PERMISSIONS;
  return {
    id: typeof id === 'string' ? id : undefined, startsAtMs, deadlineAtMs,
    targetC: kind === 'temperature' && isFiniteNumber(targetC) ? targetC : undefined, permissions,
  };
}

function matchesPermissions(raw: Record<string, unknown>, expected: TaskEvaluation['permissions']): boolean {
  return raw.budgetExempt === expected.budgetExempt && raw.limitLowerPriority === expected.limitLowerPriority
    && raw.pauseLowerPriority === expected.pauseLowerPriority;
}

/** A saved target names a temperature, so only a goal with that temperature holds it. */
const hasLevel = (goal: ActionGoal, target: unknown): boolean => (
  isUnknownRecord(target) && target.kind === 'temperature' && isFiniteNumber(target.targetC)
  && goal.targetC === target.targetC
);

/**
 * A target is a covering goal's own level. An absent target is the level of the one goal whose
 * window holds the action. A sponsor is a covering goal holding the action's level; an absent
 * sponsor uses no grant. Stored grants, where a row still has them, equal the sponsor's.
 */
function matchesGoals(
  action: Record<string, unknown> & { startMs: number; endMs: number }, goals: readonly ActionGoal[],
): boolean {
  const { startMs, endMs, sponsor, target, permissions } = action;
  const holds = (goal: ActionGoal | undefined): goal is ActionGoal => goal !== undefined
    && startMs >= goal.startsAtMs && endMs <= goal.deadlineAtMs;
  const covers = (goal: ActionGoal | undefined) => holds(goal) && (target === undefined || hasLevel(goal, target));
  if (target === undefined ? goals.filter(holds).length !== 1 : !goals.some(covers)) return false;
  if (sponsor !== undefined && (typeof sponsor !== 'number' || !Number.isSafeInteger(sponsor)
    || !covers(goals[sponsor]))) return false;
  const grants = sponsor === undefined ? NO_TASK_PERMISSIONS : goals[sponsor]!.permissions;
  return permissions === undefined || (isUnknownRecord(permissions) && matchesPermissions(permissions, grants));
}

/**
 * A stored shared-device action may also carry `permissions`, its sponsor's grants.
 * Readers derive them from the sponsor, so a stored set is checked against that and dropped.
 */
type StoredDeviceAction = DeviceAction & { permissions?: unknown };

function isAction(value: unknown, goals: readonly ActionGoal[]): value is StoredDeviceAction {
  if (!isUnknownRecord(value) || !isActionSpan(value)
    || !isFiniteNumber(value.plannedKWh) || value.plannedKWh < 0
    || !isFiniteNumber(value.plannedAdmissionPowerKw)) return false;
  // Energy draws on a step at positive power. A 0 kWh action claims no step, power or grant.
  const draw = value.plannedKWh > 0
    ? value.plannedAdmissionPowerKw > 0 && isKey(value.stepId)
    : value.plannedAdmissionPowerKw === 0 && value.stepId === undefined && value.sponsor === undefined;
  return draw && matchesGoals(value, goals);
}

type Revision = NonNullable<DeferredObjectiveActivePlanV1['latest']>;

function matchesHours(action: DeviceAction, latest: Revision, index: number): boolean {
  const hour = latest.hours[index];
  return hour !== undefined && action.startMs === hour.startsAtMs
    && hour.coversFromMs === undefined && action.endMs === hour.endsAtMs
    && action.plannedKWh === hour.plannedKWh && action.keepCharging === hour.keepCharging
    && action.plannedAdmissionPowerKw === (hour.plannedAdmissionPowerKw ?? 0);
}

function matchesSchedule(
  actions: readonly DeviceAction[], latest: Revision, deadlineAtMs: number,
): boolean {
  if (actions.length !== latest.hours.length) return false;
  let previousEnd = 0;
  for (const [index, action] of actions.entries()) {
    if (action.startMs < previousEnd || action.endMs > deadlineAtMs
      || !matchesHours(action, latest, index)) return false;
    previousEnd = action.endMs;
  }
  return true;
}

function isGoalList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isKey) && new Set(value).size === value.length;
}

const ordered = (goal: ActionGoal, previous: ActionGoal | undefined): boolean => previous === undefined
  || (goal.id !== undefined && previous.id !== undefined && goal.id > previous.id);

function hasValidActions(actions: unknown, keys: string[]): actions is StoredDeviceAction[] {
  if (!Array.isArray(actions)) return false;
  const goals = keys.map(readActionGoal);
  return goals.every((goal) => goal !== undefined)
    && goals.every((goal, index) => ordered(goal, goals[index - 1]))
    && actions.every((action) => isAction(action, goals));
}

function isGoalStatus(value: unknown): value is CommittedGoalProjection['planStatus'] {
  return value === 'on_track' || value === 'at_risk' || value === 'cannot_meet' || value === 'satisfied';
}

/** A broken view is discarded independently of the validated physical commitment. */
function readGoalProjection(
  value: unknown, goals: readonly string[], actions: readonly DeviceAction[],
): CommittedGoalProjection | undefined {
  if (!isUnknownRecord(value)) return undefined;
  const { goalIndex, actionIndices, planStatus } = value;
  if (typeof goalIndex !== 'number' || !Number.isSafeInteger(goalIndex) || !isGoalStatus(planStatus)) return undefined;
  const goal = readActionGoal(goals[goalIndex]);
  if (!goal || !Array.isArray(actionIndices)) return undefined;
  const indices = actions.flatMap((action, index) => (
    action.endMs <= goal.deadlineAtMs ? [index] : []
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
  const { goals } = raw;
  if (!hasValidActions(raw.actions, goals)) return undefined;
  const actions = raw.actions.map(({ permissions: _derived, ...action }): DeviceAction => action);
  if (!matchesSchedule(actions, latest, plan.deadlineAtMs)) return undefined;
  const userProjection = readUserProjection(raw.userProjection, goals, actions);
  const preparationProjections = readPreparationProjections(raw.preparationProjections, goals, actions);
  const optimality = readOptimality(raw.optimality);
  return {
    version: 1, deviceId: plan.deviceId, revision: latest.revision, revisedAtMs: latest.revisedAtMs,
    context, goals, actions, optimality, userProjection, preparationProjections,
  };
}
