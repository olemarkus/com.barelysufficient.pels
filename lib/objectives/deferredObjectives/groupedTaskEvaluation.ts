import { resolveContinuousHeating } from './continuousHeating';
import type { StoredObjectiveEntry } from './goalIdentity';
import { goalRunFor } from './goalRun';
import type { DeviceAllocation } from './deviceCommitment';
import type { CoordinatedDeferredObjective } from './priorityAllocation';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import { onBookingLadder, resolveObjectiveSteps } from './objectiveSteps';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import type { GoalReport, JointPlanReport, TaskEvaluationReport } from './taskEvaluationReport';
import { buildPolicyHorizonInputs } from './taskPricePlanning';
import { resolvePriceHorizonAvailableUpToMs } from './policyHorizon';
import type { DeferredObjectivePriorityReservation } from './types';
import { NO_TASK_PERMISSIONS } from './taskEvaluation';
import { captureTaskProgress } from './taskEvaluationProducer';
import {
  buildDiagnosticBase, buildKnownEnergyFields, buildWaitingForPlanDiagnostic, withUnavailableTrajectory,
} from './diagnosticFields';
import { planGroupedDeviceGoals } from './groupedDevicePlanning';
import { projectDeviceGoals, type ReadyGoal } from './groupedGoalProjection';
import {
  actionBookings, readCurrentAction, resolveReadyGoal, serveDeviceActions,
} from './deviceActions';

type Lane = 'fresh' | 'serve' | 'preview' | 'preview_frozen';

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

/** Frozen reads return before any price, profile-speed or ladder lookup for a solve. */
function selectGroupPlan(
  task: CoordinatedDeferredObjective, goals: readonly ReadyGoal[], snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders, reservations: readonly DeferredObjectivePriorityReservation[], lane: Lane,
): { kind: 'waiting'; reason: JointPlanReport['reason'] }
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
  const assessed = task.goals.map((entry) => assessGoal(task, entry, snapshot, readers));
  const waiting = (reason: JointPlanReport['reason']) => waitingForPlan(task, assessed, reason);
  if (assessed.some(({ report }) => report.objective.kind !== objective.kind)) return waiting('mixed_goal_kinds');
  if (assessed.some(({ report }) => !report.objective.goalIdentity)) return waiting('unidentified_goal');
  const goals = assessed.map(({ ready }) => ready);
  if (!device?.control.managed || !snapshot.priceOptimizationEnabled
    || !goals.every((goal) => goal !== undefined)) return waiting('unavailable');
  const selected = selectGroupPlan(task, goals, snapshot, readers, reservations, lane);
  if (selected.kind === 'waiting') return waiting(selected.reason);
  const { plan, fresh, pricedUntil } = selected;
  const { actions, replan } = serveDeviceActions(device, plan, goals, nowMs);
  const allocation = { context, goals: plan.goals, actions, optimality: plan.optimality };
  const currentAction = lane === 'fresh' || lane === 'serve'
    ? readCurrentAction(actions, goals, nowMs) : undefined;
  const report = projectDeviceGoals({
    goals, task, nowMs, allocation, currentAction, fresh, pricedUntil, scheduled: lane === 'fresh',
    replan,
  });
  return { ...report, bookings: actionBookings(task.deviceId, allocation, task.goals) };
}
