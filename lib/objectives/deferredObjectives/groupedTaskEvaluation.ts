import type { DeferredObjectiveRoster } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isRoomHeatingGoal, resolveContinuousHeating } from './continuousHeating';
import { resolveObjectiveProfileSubject } from '../profileLadder';
import type { ObjectiveDeviceInput } from '../types';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import { readModePreparationHeatingRate } from './modePreparationLead';
import { goalRunFor } from './goalRun';
import {
  actionSegments, planningGoalKey, type DeviceAction, type DeviceAllocation,
} from './deviceCommitment';
import {
  buildPreparationOrdinaryLoad, reservationsFromSegments, resolveTaskPriorityHold, type ContextualDeferredObjective,
  type CoordinatedDeferredObjective,
} from './priorityAllocation';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import { onBookingLadder, resolveHighestObjectiveAdmissionPowerKw, resolveObjectiveSteps } from './objectiveSteps';
import type {
  StampedPreparationGoal, TaskAllocationSnapshot, TaskEvaluationReaders, TaskEvaluationSnapshot,
} from './taskEvaluationInputs';
import type {
  CurrentDeviceAction, GroupedDeviceReport, GroupedGoalReport, TaskEvaluationReport,
} from './taskEvaluationReport';
import { buildPolicyHorizonInputs } from './taskPricePlanning';
import { resolvePriceHorizonAvailableUpToMs } from './policyHorizon';
import type { DeferredObjectivePriorityReservation } from './types';
import { NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import { isTaskSatisfied, resolveTaskRemainingWork, type AssessedTaskProgress } from './taskCompletion';
import { captureTaskProgress, taskPermissionsForObjective, type TaskProgressReaders } from './taskEvaluationProducer';
import {
  buildDiagnosticBase, buildKnownEnergyFields, buildWaitingForPlanDiagnostic, resolveProgressEnergy,
  withUnavailableTrajectory, ZERO_ENERGY_RESOLUTION,
} from './diagnosticFields';
import { planGroupedDeviceGoals } from './groupedDevicePlanning';
import { projectDeviceGoals, type ReadyGoal } from './groupedGoalProjection';

type Lane = 'fresh' | 'serve' | 'preview' | 'preview_frozen';
const byIdentity = (a: StoredObjectiveEntry, b: StoredObjectiveEntry): number => {
  const left = a.goalIdentity?.id ?? '';
  const right = b.goalIdentity?.id ?? '';
  return left < right ? -1 : Number(left > right);
};

function needsHeatingRate(
  goals: readonly StoredObjectiveEntry[], device: ObjectiveDeviceInput | undefined, snapshot: TaskAllocationSnapshot,
): boolean {
  if (device?.thermalDirection !== 'heating'
    || !goals.every(({ goalIdentity, kind }) => goalIdentity && kind === 'temperature')) return false;
  // Preserve a matching commitment while heater profiles are temporarily unavailable.
  const plan = snapshot.activePlans.plansByDeviceId[device.id];
  const keys = plan?.latest && !plan.pending ? plan.authority?.goals : undefined;
  if (keys?.length === goals.length && keys.every((key, index) => key === planningGoalKey(goals[index]!))) return false;
  return readModePreparationHeatingRate(snapshot.profiles, resolveObjectiveProfileSubject(device)) === null;
}

function selectLearningGoal(
  user: StoredObjectiveEntry | undefined, preparations: readonly StampedPreparationGoal[], nowMs: number,
): StoredObjectiveEntry | undefined {
  const userStart = user?.goalIdentity?.startsAtMs;
  if (userStart !== undefined && userStart <= nowMs) return user;
  return preparations.filter(({ goalIdentity }) => goalIdentity.startsAtMs <= nowMs)
    .sort((a, b) => a.deadlineAtMs - b.deadlineAtMs
      || a.goalIdentity.startsAtMs - b.goalIdentity.startsAtMs || byIdentity(a, b))[0];
}

function selectDeviceGoal(
  preparations: readonly StampedPreparationGoal[], user: StoredObjectiveEntry | undefined,
  device: ObjectiveDeviceInput | undefined, snapshot: TaskAllocationSnapshot,
): { objective: StoredObjectiveEntry; grouped?: StoredObjectiveEntry[] } | undefined {
  const { nowMs } = snapshot;
  const active = preparations.filter((goal) => goal.enabled && goal.deadlineAtMs > nowMs);
  if (!active.length) return undefined;
  const openUser = user?.enabled && user.deadlineAtMs > nowMs ? user : undefined;
  if (!openUser && active.length === 1) {
    const only = active[0]!;
    return only.goalIdentity.startsAtMs <= nowMs ? { objective: only } : undefined;
  }
  const goals = openUser ? Array<StoredObjectiveEntry>(openUser).concat(active) : active;
  const grouped = goals.slice().sort(byIdentity);
  if (needsHeatingRate(grouped, device, snapshot)) {
    const learner = selectLearningGoal(openUser, active, nowMs);
    return learner ? { objective: learner } : undefined;
  }
  // The latest goal only supplies the storage and queue boundary.
  const latest = grouped.slice().sort((a, b) => b.deadlineAtMs - a.deadlineAtMs)[0]!;
  return { objective: latest, grouped };
}

/** One rank and one turn for each device. */
export function collectDeviceGoals(
  snapshot: TaskAllocationSnapshot, deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): {
  roster: DeferredObjectiveRoster; groups: ReadonlyMap<string, readonly StoredObjectiveEntry[]>;
} {
  const { settings, preparationGoals } = snapshot;
  const groups = new Map<string, StoredObjectiveEntry[]>();
  if (!preparationGoals?.size) return { roster: settings, groups };
  const entries = new Map<string, StoredObjectiveEntry>(Object.entries(settings.objectivesByDeviceId));
  for (const [deviceId, preparations] of preparationGoals) {
    const selected = selectDeviceGoal(preparations, entries.get(deviceId), deviceById.get(deviceId), snapshot);
    if (!selected) continue;
    entries.set(deviceId, selected.objective);
    if (selected.grouped) groups.set(deviceId, selected.grouped);
  }
  return { roster: { objectivesByDeviceId: Object.fromEntries(entries) }, groups };
}

type ReadyGoalEvidence = Pick<ReadyGoal, 'progress' | 'profileEnergy'> & {
  task: Pick<ReadyGoal['task'], 'rescuePermissions'> & {
    objective: StoredObjectiveEntry & { goalIdentity: GoalIdentity };
  };
};

function resolveReadyGoal(
  objective: StoredObjectiveEntry, device: ObjectiveDeviceInput | undefined,
  progress: AssessedTaskProgress | undefined, profiles: TaskAllocationSnapshot['profiles'],
): ReadyGoalEvidence | undefined {
  const { goalIdentity } = objective;
  if (!goalIdentity || !device || !progress || progress.reasonCode) return undefined;
  // A goal accepted near its target is planned its remaining energy as a top-up, without rescue permissions.
  const work = resolveTaskRemainingWork(progress.completion);
  const profileEnergy = work === 'none' ? ZERO_ENERGY_RESOLUTION
    : resolveProgressEnergy(profiles, device, objective, progress.remainingUnits, progress);
  if (profileEnergy.reasonCode !== null) return undefined;
  return {
    task: {
      objective: { ...objective, goalIdentity },
      rescuePermissions: work === 'ordinary' ? taskPermissionsForObjective(objective) : NO_TASK_PERMISSIONS,
    },
    progress, profileEnergy,
  };
}

function assessGoal(
  task: CoordinatedDeferredObjective, objective: StoredObjectiveEntry,
  snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
) {
  const { device, deviceId } = task;
  const run = objective.preparation ? undefined : goalRunFor(objective);
  const base = { ...buildDiagnosticBase(deviceId, device, objective, snapshot), ...(run ? { run } : {}) };
  const progress = captureTaskProgress({ ...task, objective }, readers);
  const waiting = progress ? buildWaitingForPlanDiagnostic(base, objective, progress, 'replanning')
    : withUnavailableTrajectory(base, 'objective_missing_device');
  const evaluation = { ...waiting.evaluation, permissions: NO_TASK_PERMISSIONS };
  const report: GroupedGoalReport = { objective, diagnostic: { ...waiting, evaluation } };
  const evidence = resolveReadyGoal(objective, device, progress, snapshot.profiles);
  if (!evidence) return { report };
  const { task: grant, progress: readyProgress, profileEnergy } = evidence;
  const { objective: identified } = grant;
  const { goalIdentity } = identified;
  // Every group holds a temperature preparation, so another kind only waits as mixed.
  const ready: ReadyGoal | undefined = identified.kind === 'temperature' ? {
    task: {
      ...task, ...grant, objective: identified, chargingContinuity: { kind: 'off' },
      continuousHeating: resolveContinuousHeating(task, objective, readers),
    },
    progress: readyProgress, profileEnergy, direction: readyProgress.progressDirection, historyRunId: run?.historyRunId,
    base,
  } : undefined;
  return {
    report: {
      ...report,
      diagnostic: { ...report.diagnostic, ...buildKnownEnergyFields({ objective, profileEnergy }) },
      projection: {
        goalId: goalIdentity.id, revision: goalIdentity.revision, historyRunId: run?.historyRunId,
        creditedKWh: 0, shortfallKWh: profileEnergy.energyNeededKWh, usesDeadlineReserve: false, actionIndices: [],
      },
    },
    ready,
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

const sameGrants = (a: TaskEvaluation['permissions'], b: TaskEvaluation['permissions']): boolean => (
  a.budgetExempt === b.budgetExempt && a.limitLowerPriority === b.limitLowerPriority
  && a.pauseLowerPriority === b.pauseLowerPriority
);

/** Never pool grants. The active revision already matched the complete canonical roster. */
function canServe(
  action: DeviceAction, goals: readonly ReadyGoalEvidence[], objectives: readonly StoredObjectiveEntry[],
): boolean {
  if (!action.target) return false;
  const { sponsor } = action;
  if (sponsor === undefined) return goals.some((goal) => supportsAction(goal, action));
  const owner = goals[sponsor];
  // A sponsor satisfied or accepted near its target no longer holds the grants its action uses.
  return owner !== undefined && supportsAction(owner, action)
    && sameGrants(owner.task.rescuePermissions, actionPermissions(action, objectives));
}

function servedGroupActions(
  device: ObjectiveDeviceInput, allocation: DeviceAllocation, goals: readonly ReadyGoalEvidence[], nowMs: number,
) {
  const remaining = allocation.actions.filter((action) => action.endMs > nowMs);
  const objectives = goals.map(({ task }) => task.objective);
  const actions = remaining.flatMap((action): DeviceAction[] => {
    if (canServe(action, goals, objectives)) return [action];
    // The room is at the target this energy was for: keep it warm until the replan.
    const met = goals.some((goal) => isTaskSatisfied(goal.progress.completion)
      && isRoomHeatingGoal(device, goal.task.objective) && coversAction(goal, action));
    if (!met) return [];
    const { stepId: _step, sponsor: _sponsor, ...span } = action;
    return [{ ...span, plannedKWh: 0, plannedAdmissionPowerKw: 0, permissions: NO_TASK_PERMISSIONS }];
  });
  return { actions, replan: remaining.some((action) => !actions.includes(action)) };
}

/** Project the already accepted grouped work without allocating or using the representative goal's status. */
export function readServedGroupAllocation(
  task: ContextualDeferredObjective,
  snapshot: Pick<TaskAllocationSnapshot, 'profiles' | 'nowMs'>,
  readers: TaskProgressReaders,
): DeviceAllocation | undefined {
  const { device, groupedGoals, commitment } = task;
  if (!device?.control.managed || !groupedGoals || commitment.kind !== 'accepted') return undefined;
  const goals = groupedGoals.map((objective) => resolveReadyGoal(
    objective, device, captureTaskProgress({ ...task, objective }, readers), snapshot.profiles,
  ));
  if (!goals.every((goal) => goal !== undefined)) return undefined;
  const { authority } = commitment;
  const { context, goals: keys, optimality } = authority;
  return { context, goals: keys, optimality,
    actions: servedGroupActions(device, authority, goals, snapshot.nowMs).actions };
}

function readCurrentAction(
  actions: readonly DeviceAction[], goals: readonly ReadyGoal[], nowMs: number,
): CurrentDeviceAction | undefined {
  const action = actions.find(({ startMs, endMs }) => startMs <= nowMs && nowMs < endMs);
  if (!action?.target) return undefined;
  const witness = action.sponsor === undefined ? undefined : goals[action.sponsor]?.task.objective.goalIdentity;
  const permissions = actionPermissions(action, goals.map(({ task }) => task.objective));
  return { ...action, target: action.target, permissions, ...(witness ? { witness } : {}) };
}

// The ordinary preparation load keeps its own condition, the user goal's
// window, apart from whether the user goal governs the device.
function groupedOrdinaryPowerKw(
  user: StoredObjectiveEntry | undefined, device: ObjectiveDeviceInput | undefined, nowMs: number,
): number | null {
  const userWindowOpen = user?.goalIdentity && user.goalIdentity.startsAtMs <= nowMs && user.deadlineAtMs > nowMs;
  return !userWindowOpen && device?.control.commandAuthority ? resolveHighestObjectiveAdmissionPowerKw(device) : null;
}

export function groupedDeviceClaims(
  report: TaskEvaluationReport, task: Pick<CoordinatedDeferredObjective, 'deviceId' | 'device' | 'reservationEligible'>,
  readers: TaskEvaluationReaders,
  nowMs: number, reservationEndMs: number,
) {
  const { grouped, diagnostic: { evaluation } } = report;
  if (!grouped?.allocation || !task.reservationEligible) return { reservations: [], loadAccountedFor: false };
  const { deviceId, device } = task;
  // Each goal answers for itself. Its served actions already carry only the
  // energy some goal with work backs, so the device holds them while one goal does.
  const holds = grouped.goals.map(({ objective, diagnostic: { evaluation: goal } }) => (
    resolveTaskPriorityHold({ ...task, objective }, goal, readers, nowMs)
  ));
  const objectives = grouped.goals.map(({ objective }) => objective);
  const bookings = holds.some(({ holdsBookings }) => holdsBookings) ? grouped.allocation.actions.flatMap((action) => (
    reservationsFromSegments(
      deviceId, actionSegments({ ...grouped.allocation!, actions: [action] }),
      actionPermissions(action, objectives).budgetExempt,
    )
  )) : [];
  const userIndex = grouped.goals.findIndex(({ objective }) => !objective.preparation);
  const userHold = holds[userIndex];
  const ordinaryPower = groupedOrdinaryPowerKw(grouped.goals[userIndex]?.objective, device, nowMs);
  const ordinary = ordinaryPower === null ? [] : buildPreparationOrdinaryLoad(
    evaluation, bookings, ordinaryPower, nowMs, reservationEndMs, false,
  );
  return {
    reservations: [...bookings, ...ordinary],
    loadAccountedFor: userHold?.governs === true || userHold?.suppressed === true || ordinaryPower !== null,
  };
}

function waitingForPlan(
  task: CoordinatedDeferredObjective,
  assessed: readonly ReturnType<typeof assessGoal>[],
  reason: GroupedDeviceReport['reason'],
): TaskEvaluationReport {
  const goals = assessed.map(({ report }) => report);
  const { diagnostic } = goals.find((item) => item.objective === task.objective)!;
  return { diagnostic, grouped: { kind: 'waiting', reason, goals } };
}

/** Frozen reads return before any price, profile-speed or ladder lookup for a solve. */
function selectGroupPlan(
  task: CoordinatedDeferredObjective, goals: readonly ReadyGoal[], snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders, reservations: readonly DeferredObjectivePriorityReservation[], lane: Lane,
): { kind: 'waiting'; reason: GroupedDeviceReport['reason'] }
  | { kind: 'selected'; plan: DeviceAllocation; fresh: boolean; pricedUntil: number | null } {
  const { device, objective, commitment, allocationContext: context } = task;
  const accepted = commitment.kind === 'accepted' ? commitment : undefined;
  const fallback = accepted
    ? { kind: 'selected', plan: accepted.authority, fresh: false, pricedUntil: null } as const
    : { kind: 'waiting', reason: 'awaiting_plan' } as const;
  if (!device || lane === 'serve' || lane === 'preview_frozen') return fallback;
  const { nowMs } = snapshot;
  const heating = resolveTaskHeatingPowerKw(device, objective.kind, snapshot.profiles, nowMs);
  const steps = resolveObjectiveSteps(onBookingLadder(device), heating);
  if (!steps.length) return fallback;
  const deadline = objective.deadlineAtMs;
  const prices = readers.buildPriceHorizon(nowMs, deadline, snapshot.priceBasis);
  const result = planGroupedDeviceGoals({
    context, goals, steps, commitment: accepted?.latest.hours,
    horizonInputs: buildPolicyHorizonInputs(snapshot, task, reservations, deadline, prices),
  });
  if (result.kind === 'unsupported') return { kind: 'waiting', reason: result.reason };
  if (result.kind === 'unavailable') return fallback;
  return {
    kind: 'selected', plan: result.allocation, fresh: true, pricedUntil: resolvePriceHorizonAvailableUpToMs(prices),
  };
}

export function evaluateGroupedTask(
  task: CoordinatedDeferredObjective, snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[], lane: Lane,
): TaskEvaluationReport {
  const { nowMs } = snapshot;
  const { device, objective, allocationContext: context } = task;
  const assessed = task.groupedGoals!.map((entry) => assessGoal(task, entry, snapshot, readers));
  const waiting = (reason: GroupedDeviceReport['reason']) => waitingForPlan(task, assessed, reason);
  if (assessed.some(({ report }) => report.objective.kind !== objective.kind)) return waiting('mixed_goal_kinds');
  if (assessed.some(({ report }) => !report.objective.goalIdentity)) return waiting('unidentified_goal');
  const goals = assessed.map(({ ready }) => ready);
  if (!device?.control.managed || !snapshot.priceOptimizationEnabled
    || !goals.every((goal) => goal !== undefined)) return waiting('unavailable');
  const selected = selectGroupPlan(task, goals, snapshot, readers, reservations, lane);
  if (selected.kind === 'waiting') return waiting(selected.reason);
  const { plan, fresh, pricedUntil } = selected;
  const { actions, replan } = servedGroupActions(device, plan, goals, nowMs);
  const allocation = { context, goals: plan.goals, actions, optimality: plan.optimality };
  const currentAction = lane === 'fresh' || lane === 'serve'
    ? readCurrentAction(actions, goals, nowMs) : undefined;
  return projectDeviceGoals({
    goals, task, nowMs, allocation, currentAction, fresh, pricedUntil, scheduled: lane === 'fresh',
    replan,
  });
}
