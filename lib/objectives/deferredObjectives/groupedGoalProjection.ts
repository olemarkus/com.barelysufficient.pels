import { DEADLINE_RESERVE_MS } from './deadline';
import { actionHours, type CommittedGoalProjection, type DeviceAllocation, type RecordedAllocation }
  from './deviceCommitment';
import { buildKnownEnergyFields } from './diagnosticFields';
import { projectCommittedSchedule } from './frozenHorizonPlan';
import { finalizeHorizonPlan } from './currentHourClaim';
import { reportAppliedPermissions } from './completionDiagnostic';
import type { GroupedDevicePlan } from './groupedDevicePlanning';
import type { CurrentDeviceAction, GroupedGoalReport, ReadyGoal } from './groupedTaskEvaluation';
import type { CoordinatedDeferredObjective } from './priorityAllocation';
import { NO_TASK_PERMISSIONS } from './taskEvaluation';
import type { TaskEvaluationReport } from './taskEvaluationCoordinator';
import { buildAllocatedTaskEvaluation } from './taskEvaluationProducer';
import type { DeferredObjectiveHorizonPlan } from './types';

type Fresh = Extract<GroupedDevicePlan, { kind: 'allocated' }>;
type Projection = Fresh['goals'][number];

type DeviceProjection = {
  task: CoordinatedDeferredObjective;
  goals: readonly ReadyGoal[];
  nowMs: number;
  allocation: DeviceAllocation;
  currentAction?: CurrentDeviceAction;
  fresh?: Fresh;
  pricedUntil: number | null;
  scheduled: boolean;
  replan: boolean;
};

/** A frozen projection only accounts for the remaining portion of each physical
 * span. Heat already present is part of the observed baseline. */
function frozenProgress(goal: ReadyGoal, device: DeviceProjection): Projection {
  const { objective } = goal.task;
  const { goalIdentity: { id: goalId, revision, startsAtMs }, deadlineAtMs } = objective;
  let creditedKWh = 0;
  let primaryKWh = 0;
  const actionIndices = device.allocation.actions.flatMap((action, index) => {
    if (action.endMs > deadlineAtMs || objective.kind === 'energy' && action.startMs < startsAtMs) return [];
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
  const projection = device.fresh?.goals.find(({ goalId }) => goalId === objective.goalIdentity.id)
    ?? frozenProgress(goal, device);
  const horizonPlan = projectPlan(goal, device, projection, physical);
  const active = device.currentAction;
  const permissions = active && (physical || active.witness?.id === projection.goalId)
    ? active.permissions : NO_TASK_PERMISSIONS;
  const evaluation = { ...buildAllocatedTaskEvaluation(deviceId, objective, progress, horizonPlan), permissions };
  const diagnostic = {
    ...base, ...buildKnownEnergyFields({ objective, profileEnergy }), ...reportAppliedPermissions(evaluation),
    currentValue: progress.currentValue,
    trajectory: { kind: 'resolved' as const, status: horizonPlan.status }, reasonCode: horizonPlan.statusDetail,
    evaluation, horizonPlan, horizonBucketCount: horizonPlan.plannedBuckets.length,
    allocationContextSignature: device.allocation.context, allocationRank: device.task.priority,
  };
  return { objective, evaluation, diagnostic, projection };
}

function recordedAllocation(allocation: DeviceAllocation, goals: readonly GroupedGoalReport[]): RecordedAllocation {
  const preparationProjections: CommittedGoalProjection[] = [];
  let userProjection: RecordedAllocation['userProjection'];
  for (const [goalIndex, { objective, projection, diagnostic }] of goals.entries()) {
    const horizon = diagnostic.horizonPlan;
    if (!projection || !horizon || horizon.status === 'invalid') continue;
    const view = { goalIndex, actionIndices: projection.actionIndices, planStatus: horizon.status };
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
  const { evaluation, diagnostic } = projectGoal(owner, device, true);
  return {
    evaluation,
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
