import type {
  DeferredObjectivePreparationOrigin, DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import { goalRunFor } from './goalRun';
import {
  actionSegments, type DeviceAction, type DeviceAllocation,
} from './deviceCommitment';
import {
  buildPreparationOrdinaryLoad, reservationsFromSegments, type CoordinatedDeferredObjective,
} from './priorityAllocation';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import { onBookingLadder, resolveHighestObjectiveAdmissionPowerKw, resolveObjectiveSteps } from './objectiveSteps';
import type { TaskEvaluationReaders, TaskEvaluationReport, TaskEvaluationSnapshot } from './taskEvaluationCoordinator';
import { buildPolicyHorizonInputs } from './taskPricePlanning';
import {
  resolvePriceHorizonAvailableUpToMs, type DeferredObjectivePriorityReservation,
} from './policyHorizon';
import { NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import { isTaskSatisfied, type AssessedTaskProgress } from './taskCompletion';
import { captureTaskProgress, taskPermissionsForObjective } from './taskEvaluationProducer';
import {
  buildDiagnosticBase, buildKnownEnergyFields, buildWaitingForPlanDiagnostic, resolveProgressEnergy,
  withUnavailableTrajectory, ZERO_ENERGY_RESOLUTION,
} from './diagnosticFields';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import {
  planGroupedDeviceGoals, type GroupedDevicePlan, type GroupedPlanningGoal,
} from './groupedDevicePlanning';
import { projectDeviceGoals } from './groupedGoalProjection';

export type StampedPreparationGoal = StoredObjectiveEntry & {
  goalIdentity: GoalIdentity;
  preparation: DeferredObjectivePreparationOrigin;
};

type Allocated = Extract<GroupedDevicePlan, { kind: 'allocated' }>;
export type CurrentDeviceAction = DeviceAction & Required<Pick<DeviceAction, 'target' | 'permissions'>> & {
  witness?: GoalIdentity;
};

export type GroupedGoalReport = {
  objective: StoredObjectiveEntry;
  diagnostic: DeferredObjectiveDiagnostic;
  evaluation: TaskEvaluation;
  projection?: Allocated['goals'][number];
};

export type GroupedDeviceReport = {
  kind: 'fresh' | 'frozen' | 'waiting';
  allocation?: DeviceAllocation;
  currentAction?: CurrentDeviceAction;
  goals: readonly GroupedGoalReport[];
  reason?: Extract<GroupedDevicePlan, { kind: 'unsupported' }>['reason']
    | 'unavailable' | 'awaiting_plan' | 'unidentified_goal';
  replan?: true;
};

type Lane = 'fresh' | 'serve' | 'preview' | 'preview_frozen';
type GroupResult = {
  report: TaskEvaluationReport;
  reservations: DeferredObjectivePriorityReservation[];
  loadAccountedFor: boolean;
};

const byIdentity = (a: StoredObjectiveEntry, b: StoredObjectiveEntry): number => {
  const left = a.goalIdentity?.id ?? '';
  const right = b.goalIdentity?.id ?? '';
  return left < right ? -1 : Number(left > right);
};

/** One rank and one turn for the complete device horizon. The latest deadline is
 * only the storage/queue boundary. The allocator receives every goal separately. */
export function collectDeviceGoals(snapshot: TaskEvaluationSnapshot): {
  roster: DeferredObjectiveRoster; groups: ReadonlyMap<string, readonly StoredObjectiveEntry[]>;
} {
  const { settings, preparationGoals, nowMs } = snapshot;
  const groups = new Map<string, StoredObjectiveEntry[]>();
  if (!preparationGoals?.size) return { roster: settings, groups };
  const entries = new Map(Object.entries(settings.objectivesByDeviceId));
  for (const [deviceId, preparations] of preparationGoals) {
    const active = preparations.filter((goal) => goal.enabled && goal.deadlineAtMs > nowMs);
    if (!active.length) continue;
    const user = entries.get(deviceId);
    const goals: StoredObjectiveEntry[] = user?.enabled && user.deadlineAtMs > nowMs
      ? Array<StoredObjectiveEntry>(user).concat(active) : active;
    if (goals.length === 1 && active[0]!.goalIdentity.startsAtMs > nowMs) continue;
    const latest = goals.slice().sort((a, b) => b.deadlineAtMs - a.deadlineAtMs || byIdentity(a, b))[0]!;
    entries.set(deviceId, latest);
    if (goals.length > 1) groups.set(deviceId, goals.slice().sort(byIdentity));
  }
  return { roster: { objectivesByDeviceId: Object.fromEntries(entries) }, groups };
}

export type ReadyGoal = GroupedPlanningGoal & {
  base: DeferredObjectiveDiagnostic;
  progress: Extract<AssessedTaskProgress, { reasonCode: null }>;
};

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
  const report: GroupedGoalReport = { objective, evaluation, diagnostic: { ...waiting, evaluation } };
  const { goalIdentity } = objective;
  if (!goalIdentity || !device || !progress || progress.reasonCode) return { report };
  const satisfied = isTaskSatisfied(progress.completion);
  const profileEnergy = satisfied || progress.remainingUnits <= 0 ? ZERO_ENERGY_RESOLUTION
    : resolveProgressEnergy(snapshot.profiles, device, objective, progress.remainingUnits, progress);
  if (profileEnergy.reasonCode !== null) return { report };
  const ready: ReadyGoal = {
    task: {
      ...task, objective: { ...objective, goalIdentity }, chargingContinuity: { kind: 'off' },
      rescuePermissions: satisfied ? NO_TASK_PERMISSIONS : taskPermissionsForObjective(objective),
    },
    progress, profileEnergy, direction: progress.progressDirection, historyRunId: run?.historyRunId, base,
  };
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

function supportsAction(goal: ReadyGoal, action: DeviceAction): boolean {
  const { objective } = goal.task;
  if (isTaskSatisfied(goal.progress.completion) || action.startMs < objective.goalIdentity.startsAtMs
    || action.endMs > objective.deadlineAtMs) return false;
  if (objective.kind === 'energy') return action.target?.kind === 'energy';
  return objective.kind === 'temperature' && action.target?.kind === 'temperature'
    && action.target.targetC === objective.targetTemperatureC;
}

/** Never pool grants. The active revision already matched the complete canonical roster. */
function canServe(action: DeviceAction, goals: readonly ReadyGoal[]): boolean {
  const { sponsor, permissions } = action;
  if (!action.target || !permissions) return false;
  if (sponsor === undefined) return goals.some((goal) => supportsAction(goal, action))
    && !permissions.budgetExempt && !permissions.limitLowerPriority && !permissions.pauseLowerPriority;
  const owner = goals[sponsor];
  if (!owner || !supportsAction(owner, action)) return false;
  const grants = owner.task.rescuePermissions;
  return grants.budgetExempt === permissions.budgetExempt
    && grants.limitLowerPriority === permissions.limitLowerPriority
    && grants.pauseLowerPriority === permissions.pauseLowerPriority;
}

function readCurrentAction(
  actions: readonly DeviceAction[], goals: readonly ReadyGoal[], nowMs: number,
): CurrentDeviceAction | undefined {
  const action = actions.find(({ startMs, endMs }) => startMs <= nowMs && nowMs < endMs);
  if (!action?.target || !action.permissions) return undefined;
  const witness = action.sponsor === undefined ? undefined : goals[action.sponsor]?.task.objective.goalIdentity;
  return { ...action, target: action.target, permissions: action.permissions, ...(witness ? { witness } : {}) };
}

function deviceClaims(
  report: TaskEvaluationReport, task: CoordinatedDeferredObjective, readers: TaskEvaluationReaders,
  nowMs: number, reservationEndMs: number,
): GroupResult {
  const { grouped, evaluation } = report;
  if (!grouped?.allocation || !task.reservationEligible) return { report, reservations: [], loadAccountedFor: false };
  const { deviceId, device } = task;
  const suppressed = grouped.goals.every(({ objective, evaluation: goal }) => (
    isTaskSatisfied(goal.completion) || readers.isReservationSuppressed(
      deviceId, objective.deadlineAtMs, objective.preparation, objective.goalIdentity,
    )
  ));
  const bookings = suppressed ? [] : actionSegments(grouped.allocation).flatMap((span, index) => (
    reservationsFromSegments(deviceId, [span], grouped.allocation!.actions[index]!.permissions!.budgetExempt)
  ));
  const user = grouped.goals.find(({ objective }) => !objective.preparation)?.objective;
  const governs = user?.goalIdentity && user.goalIdentity.startsAtMs <= nowMs && user.deadlineAtMs > nowMs;
  const ordinaryPower = !governs && device?.control.commandAuthority ? resolveHighestObjectiveAdmissionPowerKw(device)
    : null;
  const ordinary = ordinaryPower === null ? [] : buildPreparationOrdinaryLoad(
    evaluation, bookings, ordinaryPower, nowMs, reservationEndMs, false,
  );
  return {
    report, reservations: [...bookings, ...ordinary], loadAccountedFor: Boolean(governs) || ordinaryPower !== null,
  };
}

function waitingForPlan(
  task: CoordinatedDeferredObjective,
  assessed: readonly ReturnType<typeof assessGoal>[],
  reason: GroupedDeviceReport['reason'],
): GroupResult {
  const goals = assessed.map(({ report }) => report);
  const { evaluation, diagnostic } = goals.find((item) => item.objective === task.objective)!;
  return {
    report: { evaluation, diagnostic, grouped: { kind: 'waiting', reason, goals } },
    reservations: [], loadAccountedFor: false,
  };
}

/** Frozen reads return before any price, profile-speed or ladder lookup for a solve. */
function selectGroupPlan(
  task: CoordinatedDeferredObjective, goals: readonly ReadyGoal[], snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders, reservations: readonly DeferredObjectivePriorityReservation[], lane: Lane,
): { kind: 'waiting'; reason: GroupedDeviceReport['reason'] }
  | { kind: 'selected'; plan: DeviceAllocation; fresh?: Allocated; pricedUntil: number | null } {
  const { device, objective, commitment, planningContextSignature: context } = task;
  const accepted = commitment.kind === 'accepted' ? commitment : undefined;
  const fallback = accepted
    ? { kind: 'selected', plan: accepted.authority, pricedUntil: null } as const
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
    kind: 'selected', plan: result.allocation, fresh: result, pricedUntil: resolvePriceHorizonAvailableUpToMs(prices),
  };
}

export function evaluateGroupedTask(
  task: CoordinatedDeferredObjective, snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[], reservationEndMs: number, lane: Lane,
): GroupResult {
  const { nowMs } = snapshot;
  const { device, objective, planningContextSignature: context } = task;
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
  const remaining = plan.actions.filter((action) => action.endMs > nowMs);
  const actions = remaining.filter((action) => canServe(action, goals));
  const allocation = { context, goals: plan.goals, actions, optimality: plan.optimality };
  const currentAction = lane === 'fresh' || lane === 'serve'
    ? readCurrentAction(actions, goals, nowMs) : undefined;
  const report = projectDeviceGoals({
    goals, task, nowMs, allocation, currentAction, fresh, pricedUntil, scheduled: lane === 'fresh',
    replan: remaining.length !== actions.length,
  });
  return deviceClaims(report, task, readers, nowMs, reservationEndMs);
}
