import { DEADLINE_RESERVE_MS } from './deadline';
import { actionHours, type CommittedGoalProjection, type DeviceAllocation, type RecordedAllocation }
  from './deviceCommitment';
import { buildKnownEnergyFields } from './diagnosticFields';
import { projectCommittedSchedule } from './frozenHorizonPlan';
import { reportedPlanStatus } from './activePlanRevisionBuild';
import { finalizeHorizonPlan } from './currentHourClaim';
import type { GroupedPlanningGoal } from './groupedDevicePlanning';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { CoordinatedDeferredObjective } from './priorityAllocation';
import type { AssessedTaskProgress } from './taskCompletion';
import { allocatedTaskPlan, NO_TASK_PERMISSIONS } from './taskEvaluation';
import type { CurrentDeviceAction, GroupedGoalReport, TaskEvaluationReport } from './taskEvaluationReport';
import { buildAllocatedTaskEvaluation } from './taskEvaluationProducer';
import type { DeferredObjectiveHorizonPlan } from './types';

type Projection = NonNullable<GroupedGoalReport['projection']>;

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
  scheduled: boolean;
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

function status(
  projection: Projection, goal: ReadyGoal, optimality: DeviceAllocation['optimality'],
): DeferredObjectiveHorizonPlan['status'] {
  if (goal.profileEnergy.energyNeededKWh === 0) return 'satisfied';
  if (projection.shortfallKWh > 0.001) {
    return optimality !== 'exact' || projection.creditedKWh >= goal.profileEnergy.energyExpectedKWh
      ? 'at_risk' : 'cannot_meet';
  }
  return projection.usesDeadlineReserve ? 'at_risk' : 'on_track';
}

function projectPlan(
  goal: ReadyGoal, device: DeviceProjection, projection: Projection, physical: boolean,
): DeferredObjectiveHorizonPlan {
  const { allocation, nowMs, fresh } = device;
  const actions = physical ? allocation.actions : projection.actionIndices.map((i) => allocation.actions[i]!);
  const planStatus = status(projection, goal, allocation.optimality);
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

function projectGoal(goal: ReadyGoal, device: DeviceProjection, physical = false): GroupedGoalReport {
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

function recordedAllocation(allocation: DeviceAllocation, goals: readonly GroupedGoalReport[]): RecordedAllocation {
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

/** Only the device-level report may publish an allocation. Goal views are subscribers. */
export function projectDeviceGoals(device: DeviceProjection): TaskEvaluationReport {
  const goals = device.goals.map((goal) => projectGoal(goal, device));
  const ownerId = device.task.objective.goalIdentity!.id;
  const owner = device.goals.find(({ task }) => task.objective.goalIdentity.id === ownerId)!;
  const { diagnostic } = projectGoal(owner, device, true);
  return {
    diagnostic: device.fresh && device.scheduled
      ? {
        ...diagnostic, scheduledReplan: true, replaceCommitment: true,
        allocation: recordedAllocation(device.allocation, goals),
      } : diagnostic,
    grouped: {
      kind: device.fresh ? 'fresh' : 'frozen', goals, allocation: device.allocation,
      ...(device.currentAction ? { currentAction: device.currentAction } : {}),
      ...(device.replan ? { replan: true } : {}),
    },
  };
}
