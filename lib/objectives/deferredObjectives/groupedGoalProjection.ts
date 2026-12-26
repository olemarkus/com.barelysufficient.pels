import { getSteppedLoadHighestStep } from '../../../packages/shared-domain/src/deviceControlProfiles';
import { DEADLINE_RESERVE_MS } from './deadline';
import {
  actionHours, keepsToBookedStep, type CommittedGoalProjection, type DeviceAllocation, type RecordedAllocation,
} from './deviceCommitment';
import {
  buildDiagnosticBase, buildKnownEnergyFields, buildWaitingForPlanDiagnostic, withUnavailableTrajectory,
} from './diagnosticFields';
import { projectCommittedSchedule } from './frozenHorizonPlan';
import { reportedPlanStatus } from './activePlanRevisionBuild';
import { finalizeHorizonPlan } from './currentHourClaim';
import { planGroupedDeviceGoals, type GroupedPlanningGoal } from './groupedDevicePlanning';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { CoordinatedDeferredObjective } from './priorityAllocation';
import type { AssessedTaskProgress } from './taskCompletion';
import { allocatedTaskPlan, NO_TASK_PERMISSIONS } from './taskEvaluation';
import type {
  CurrentDeviceAction, GoalReport, JointPlanReport, TaskEvaluationReport,
} from './taskEvaluationReport';
import { buildAllocatedTaskEvaluation, captureTaskProgress } from './taskEvaluationProducer';
import type { DeferredObjectiveHorizonPlan, DeferredObjectivePriorityReservation } from './types';
import type { StoredObjectiveEntry } from './goalIdentity';
import { goalRunFor } from './goalRun';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import { onBookingLadder, resolveObjectiveSteps } from './objectiveSteps';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import { buildPolicyHorizonInputs } from './taskPricePlanning';
import { resolvePriceHorizonAvailableUpToMs } from './policyHorizon';
import { resolveContinuousHeating } from './continuousHeating';
import { readCurrentAction, resolveReadyGoal, serveDeviceActions } from './deviceActions';

// The joint allocator's side of a device's evaluation, behind `planDeviceGoals`:
// assess each goal, solve the device's goals together or serve the saved
// actions, and project the one set of actions onto each goal's view.

type Projection = NonNullable<GoalReport['projection']>;
const HOUR_MS = 60 * 60 * 1000;

export type ReadyGoal = GroupedPlanningGoal & {
  historyRunId?: string;
  base: DeferredObjectiveDiagnostic;
  progress: Extract<AssessedTaskProgress, { reasonCode: null }>;
};

type DeviceProjection = {
  task: CoordinatedDeferredObjective;
  goals: readonly ReadyGoal[];
  nowMs: number;
  allocation: DeviceAllocation;
  currentAction?: CurrentDeviceAction;
  fresh: boolean;
  pricedUntil: number | null;
  replan: boolean;
};

/** Fresh and saved plans alike credit only the remaining portion of each physical
 * span. Heat already present is part of the observed baseline. */
function frozenProgress(goal: ReadyGoal, device: DeviceProjection): Projection {
  const { objective } = goal.task;
  const { goalIdentity: { id: goalId, revision }, deadlineAtMs } = objective;
  let creditedKWh = 0;
  let primaryKWh = 0;
  const actionIndices = device.allocation.actions.flatMap((action, index) => {
    if (action.endMs > deadlineAtMs) return [];
    const remaining = action.endMs - Math.max(action.startMs, device.nowMs);
    const energy = action.plannedKWh * remaining / (action.endMs - action.startMs);
    creditedKWh += energy;
    if (action.endMs <= deadlineAtMs - DEADLINE_RESERVE_MS) primaryKWh += energy;
    return [index];
  });
  const need = goal.profileEnergy.energyNeededKWh;
  return {
    goalId, revision, creditedKWh, actionIndices,
    ...(goal.historyRunId ? { historyRunId: goal.historyRunId } : {}),
    shortfallKWh: Math.max(0, need - creditedKWh),
    usesDeadlineReserve: Math.min(need, creditedKWh) - primaryKWh > 1e-10,
  };
}

/**
 * What the goal's booked actions hold from now with the device at its top step. A
 * stepped device climbs past a booked step where the goal needs it
 * (`currentPeriodNeed.ts`), so a shortfall at the booked steps is not yet a miss.
 * An action that keeps to its booked step holds only what it books.
 */
function climbedKWh(projection: Projection, device: DeviceProjection): number {
  const input = device.task.device;
  const profile = input?.steppedLoadProfile;
  const topKw = (profile ? getSteppedLoadHighestStep(profile)?.planningPowerW ?? 0 : 0) / 1000;
  let kWh = 0;
  for (const index of projection.actionIndices) {
    const action = device.allocation.actions[index]!;
    if (action.plannedKWh <= 0) continue;
    const spanMs = action.endMs - action.startMs;
    const share = Math.max(0, action.endMs - Math.max(action.startMs, device.nowMs)) / spanMs;
    const climbs = input !== undefined && !keepsToBookedStep(action, input.control);
    kWh += (climbs ? Math.max(action.plannedKWh, topKw * spanMs / HOUR_MS) : action.plannedKWh) * share;
  }
  return kWh;
}

function status(
  projection: Projection, goal: ReadyGoal, device: DeviceProjection,
): DeferredObjectiveHorizonPlan['status'] {
  const { energyNeededKWh, energyExpectedKWh } = goal.profileEnergy;
  if (energyNeededKWh === 0) return 'satisfied';
  if (projection.shortfallKWh > 0.001) {
    return device.allocation.optimality !== 'exact' || projection.creditedKWh >= energyExpectedKWh
      || climbedKWh(projection, device) >= energyNeededKWh ? 'at_risk' : 'cannot_meet';
  }
  return projection.usesDeadlineReserve ? 'at_risk' : 'on_track';
}

function projectPlan(
  goal: ReadyGoal, device: DeviceProjection, projection: Projection, physical: boolean,
): DeferredObjectiveHorizonPlan {
  const { allocation, nowMs, fresh } = device;
  const actions = physical ? allocation.actions : projection.actionIndices.map((i) => allocation.actions[i]!);
  const planStatus = status(projection, goal, device);
  // The joint solver commits explicit actions. A joint miss does not
  // authorize the ordinary allocator's unbooked free-capacity claim.
  const plan = projectCommittedSchedule(nowMs, goal.task, {
    planStatus, drawWindows: actions, hours: actionHours({ ...allocation, actions }),
    floorShortfallCause: 'none', budgetContributedToShortfall: false,
  }, goal.profileEnergy, 'device_action');
  return finalizeHorizonPlan({
    ...plan,
    status: planStatus,
    ...(planStatus === 'satisfied' ? { statusDetail: 'energy_already_met' as const } : {}),
    usesDeadlineReserve: projection.usesDeadlineReserve,
    unplannedUsefulEnergyKWh: projection.shortfallKWh,
    ...(fresh ? { pricesAvailableUpToMs: device.pricedUntil } : { frozenRead: true as const }),
  });
}

function projectGoal(goal: ReadyGoal, device: DeviceProjection, physical = false): GoalReport {
  const { task: { objective, deviceId }, progress, profileEnergy, base } = goal;
  const projection = frozenProgress(goal, device);
  const horizonPlan = projectPlan(goal, device, projection, physical);
  const active = device.currentAction;
  const permissions = active && (physical || active.witness?.id === projection.goalId)
    ? active.permissions : NO_TASK_PERMISSIONS;
  const evaluation = { ...buildAllocatedTaskEvaluation(deviceId, objective, progress, horizonPlan), permissions };
  const diagnostic = {
    ...base, ...buildKnownEnergyFields({ objective, profileEnergy }),
    currentValue: progress.currentValue,
    trajectory: { kind: 'resolved' as const, status: horizonPlan.status }, reasonCode: horizonPlan.statusDetail,
    evaluation, horizonBucketCount: horizonPlan.plannedBuckets.length,
    allocationContext: device.allocation.context, allocationRank: device.task.priority,
  };
  return { objective, diagnostic, projection };
}

/** The device's allocation with each goal's saved view, as a scheduled turn records it. */
export function recordedAllocation(allocation: DeviceAllocation, goals: readonly GoalReport[]): RecordedAllocation {
  const preparationProjections: CommittedGoalProjection[] = [];
  let userProjection: RecordedAllocation['userProjection'];
  for (const [goalIndex, { objective, projection, diagnostic }] of goals.entries()) {
    if (!projection) continue;
    const horizon = allocatedTaskPlan(diagnostic.evaluation);
    if (horizon.status === 'invalid') continue;
    // The saved status follows completion, as a single goal's revision does.
    const planStatus = reportedPlanStatus(diagnostic, horizon);
    if (planStatus === 'invalid') continue;
    const view = { goalIndex, actionIndices: projection.actionIndices, planStatus };
    if (objective.preparation) {
      // eslint-disable-next-line functional/immutable-data -- Collect projections in physical roster order.
      preparationProjections.push(view);
    } else if (projection.historyRunId) {
      // eslint-disable-next-line no-restricted-syntax -- Construct one user view for this device.
      userProjection = { ...view,
        historyRunId: projection.historyRunId,
        energyNeededKWh: horizon.energyNeededKWh,
        energyExpectedKWh: diagnostic.energyExpectedKWh ?? horizon.energyNeededKWh,
      };
    }
  }
  return { ...allocation, userProjection, preparationProjections };
}

/** The device-level diagnostic carries what a turn records. Goal views are subscribers. */
export function projectDeviceGoals(device: DeviceProjection): TaskEvaluationReport {
  const goals = device.goals.map((goal) => projectGoal(goal, device));
  const ownerId = device.task.objective.goalIdentity!.id;
  const owner = device.goals.find(({ task }) => task.objective.goalIdentity.id === ownerId)!;
  const { diagnostic } = projectGoal(owner, device, true);
  return {
    diagnostic, goals, allocation: device.allocation, joint: { kind: device.fresh ? 'fresh' : 'frozen' },
    ...(device.currentAction ? { currentAction: device.currentAction } : {}),
    ...(device.replan ? { replan: true } : {}),
  };
}

/** Whether this cycle solves the device's goals afresh, and whether it serves the current action live. */
export type JointTurn = { solves: boolean; live: boolean };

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
  const report: GoalReport = { objective, diagnostic: { ...waiting, evaluation } };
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

function waitingForPlan(
  task: CoordinatedDeferredObjective,
  assessed: readonly ReturnType<typeof assessGoal>[],
  reason: JointPlanReport['reason'],
): TaskEvaluationReport {
  const goals = assessed.map(({ report }) => report);
  const { diagnostic } = goals.find((item) => item.objective === task.objective)!;
  return { diagnostic, goals, joint: { kind: 'waiting', ...(reason ? { reason } : {}) } };
}

/** Saved reads return before any price, profile-speed or ladder lookup for a solve. */
function selectGroupPlan(
  task: CoordinatedDeferredObjective, goals: readonly ReadyGoal[], snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders, reservations: readonly DeferredObjectivePriorityReservation[], solves: boolean,
): { kind: 'waiting'; reason: JointPlanReport['reason'] }
  | { kind: 'selected'; plan: DeviceAllocation; fresh: boolean; pricedUntil: number | null } {
  const { device, objective, commitment, allocationContext: context } = task;
  const accepted = commitment.kind === 'accepted' ? commitment : undefined;
  const fallback = accepted
    ? { kind: 'selected', plan: accepted.authority, fresh: false, pricedUntil: null } as const
    : { kind: 'waiting', reason: 'awaiting_plan' } as const;
  if (!device || !solves) return fallback;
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

/** Several goals on one device, planned or served as one set of actions that credits each of them. */
export function planGoalsTogether(
  task: CoordinatedDeferredObjective, snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[], turn: JointTurn,
): TaskEvaluationReport {
  const { nowMs } = snapshot;
  const { device, objective, allocationContext: context } = task;
  const assessed = task.goals.map((entry) => assessGoal(task, entry, snapshot, readers));
  const waiting = (reason: JointPlanReport['reason']) => waitingForPlan(task, assessed, reason);
  if (assessed.some(({ report }) => report.objective.kind !== objective.kind)) return waiting('mixed_goal_kinds');
  if (assessed.some(({ report }) => !report.objective.goalIdentity)) return waiting('unidentified_goal');
  const goals = assessed.map(({ ready }) => ready);
  if (!device?.control.managed || !snapshot.priceOptimizationEnabled
    || !goals.every((goal) => goal !== undefined)) return waiting('unavailable');
  const selected = selectGroupPlan(task, goals, snapshot, readers, reservations, turn.solves);
  if (selected.kind === 'waiting') return waiting(selected.reason);
  const { plan, fresh, pricedUntil } = selected;
  const { actions, replan } = serveDeviceActions(device, plan, goals, nowMs);
  const allocation = { context, goals: plan.goals, actions, optimality: plan.optimality };
  const currentAction = turn.live ? readCurrentAction(actions, goals, nowMs) : undefined;
  return projectDeviceGoals({ goals, task, nowMs, allocation, currentAction, fresh, pricedUntil, replan });
}
