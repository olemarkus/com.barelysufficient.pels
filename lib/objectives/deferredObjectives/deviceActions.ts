import { isRoomHeatingGoal } from './continuousHeating';
import type { ObjectiveDeviceInput } from '../types';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import { actionSegments, type DeviceAction, type DeviceAllocation } from './deviceCommitment';
import { reservationsFromSegments, type ContextualDeferredObjective } from './priorityAllocation';
import type { TaskAllocationSnapshot } from './taskEvaluationInputs';
import type { CurrentDeviceAction } from './taskEvaluationReport';
import type { DeferredObjectivePriorityReservation } from './types';
import { NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import { isTaskMet, resolveTaskRemainingWork, type AssessedTaskProgress } from './taskCompletion';
import {
  captureTaskProgress, liveTaskPermissions, taskPermissionsForObjective, type TaskProgressReaders,
} from './taskEvaluationProducer';
import { resolveProgressEnergy, ZERO_ENERGY_RESOLUTION } from './diagnosticFields';
import type { ReadyGoal } from './groupedGoalProjection';

// The saved actions of a device whose goals are planned together: which of
// them still serve, the one serving now, and what each holds against the
// tasks below. The evaluation and the home battery's reservation read both
// serve a saved plan through these.

export type ReadyGoalEvidence = Pick<ReadyGoal, 'progress' | 'profileEnergy'> & {
  task: Pick<ReadyGoal['task'], 'rescuePermissions'> & {
    objective: StoredObjectiveEntry & { goalIdentity: GoalIdentity };
  };
};

export function resolveReadyGoal(
  objective: StoredObjectiveEntry, device: ObjectiveDeviceInput | undefined,
  progress: AssessedTaskProgress | undefined, profiles: TaskAllocationSnapshot['profiles'],
): ReadyGoalEvidence | undefined {
  const { goalIdentity } = objective;
  if (!goalIdentity || !device || !progress || progress.reasonCode) return undefined;
  // A goal accepted near its target is planned its remaining energy as a top-up; as met, it holds no rescue grants.
  const work = resolveTaskRemainingWork(progress.completion);
  const profileEnergy = work === 'none' ? ZERO_ENERGY_RESOLUTION
    : resolveProgressEnergy(profiles, device, objective, progress.remainingUnits, progress);
  if (profileEnergy.reasonCode !== null) return undefined;
  return {
    task: {
      objective: { ...objective, goalIdentity },
      rescuePermissions: liveTaskPermissions(objective, progress.completion),
    },
    progress, profileEnergy,
  };
}

function coversAction(goal: ReadyGoalEvidence, action: DeviceAction): boolean {
  const { objective } = goal.task;
  if (action.startMs < objective.goalIdentity.startsAtMs
    || action.endMs > objective.deadlineAtMs) return false;
  return objective.kind === 'temperature' && action.target?.targetC === objective.targetTemperatureC;
}

/** Keeping a room warm outlasts the goal's need for energy. */
const supportsAction = (goal: ReadyGoalEvidence, action: DeviceAction): boolean => (
  coversAction(goal, action)
  && (action.plannedKWh === 0 || resolveTaskRemainingWork(goal.progress.completion) !== 'none')
);

/** An action uses its sponsor's standing grants. An action without a sponsor uses none. */
function actionPermissions(
  { sponsor }: DeviceAction, goals: readonly StoredObjectiveEntry[],
): TaskEvaluation['permissions'] {
  const owner = sponsor === undefined ? undefined : goals[sponsor];
  return owner ? taskPermissionsForObjective(owner) : NO_TASK_PERMISSIONS;
}

/** A sponsor satisfied or accepted near its target holds none of its standing grants live. */
function holdsStandingGrants({ task: { rescuePermissions: live, objective } }: ReadyGoalEvidence): boolean {
  const standing = taskPermissionsForObjective(objective);
  return live.budgetExempt === standing.budgetExempt && live.limitLowerPriority === standing.limitLowerPriority
    && live.pauseLowerPriority === standing.pauseLowerPriority;
}

/** Never pool grants. The active revision already matched the complete canonical roster. */
function canServe(action: DeviceAction, goals: readonly ReadyGoalEvidence[]): boolean {
  if (!action.target) return false;
  const { sponsor } = action;
  if (sponsor === undefined) return goals.some((goal) => supportsAction(goal, action));
  const owner = goals[sponsor];
  return owner !== undefined && supportsAction(owner, action) && holdsStandingGrants(owner);
}

/** The remaining actions a goal still serves, and whether some accepted action no longer does. */
export function serveDeviceActions(
  device: ObjectiveDeviceInput, allocation: DeviceAllocation, goals: readonly ReadyGoalEvidence[], nowMs: number,
) {
  const remaining = allocation.actions.filter((action) => action.endMs > nowMs);
  const actions = remaining.flatMap((action): DeviceAction[] => {
    if (canServe(action, goals)) return [action];
    // The room is at the target this energy was for: keep it warm until the replan.
    const met = goals.some((goal) => isTaskMet(goal.progress.completion)
      && isRoomHeatingGoal(device, goal.task.objective) && coversAction(goal, action));
    if (!met) return [];
    const { stepId: _step, sponsor: _sponsor, ...span } = action;
    return [{ ...span, plannedKWh: 0, plannedAdmissionPowerKw: 0 }];
  });
  return { actions, replan: remaining.some((action) => !actions.includes(action)) };
}

/** Project the already accepted grouped work without allocating or using the representative goal's status. */
export function readServedGroupAllocation(
  task: ContextualDeferredObjective,
  snapshot: Pick<TaskAllocationSnapshot, 'profiles' | 'nowMs'>,
  readers: TaskProgressReaders,
): DeviceAllocation | undefined {
  const { device, commitment } = task;
  if (!device?.control.managed || commitment.kind !== 'accepted') return undefined;
  const goals = task.goals.map((objective) => resolveReadyGoal(
    objective, device, captureTaskProgress({ ...task, objective }, readers), snapshot.profiles,
  ));
  if (!goals.every((goal) => goal !== undefined)) return undefined;
  const { authority } = commitment;
  const { context, goals: keys, optimality } = authority;
  return { context, goals: keys, optimality,
    actions: serveDeviceActions(device, authority, goals, snapshot.nowMs).actions };
}

export function readCurrentAction(
  actions: readonly DeviceAction[], goals: readonly ReadyGoal[], nowMs: number,
): CurrentDeviceAction | undefined {
  const action = actions.find(({ startMs, endMs }) => startMs <= nowMs && nowMs < endMs);
  if (!action?.target) return undefined;
  const witness = action.sponsor === undefined ? undefined : goals[action.sponsor]?.task.objective.goalIdentity;
  const permissions = actionPermissions(action, goals.map(({ task }) => task.objective));
  return { ...action, target: action.target, permissions, ...(witness ? { witness } : {}) };
}

/** Each action at its own coverage, its energy exempt as its sponsor's standing grant allows. */
export function actionBookings(
  deviceId: string, allocation: DeviceAllocation, goals: readonly StoredObjectiveEntry[],
): DeferredObjectivePriorityReservation[] {
  return allocation.actions.flatMap((action) => reservationsFromSegments(
    deviceId, actionSegments({ ...allocation, actions: [action] }), actionPermissions(action, goals).budgetExempt,
  ));
}
