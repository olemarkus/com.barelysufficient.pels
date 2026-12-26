import type { ObjectiveDeviceInput } from '../types';
import { withChargingContinuity, type CoordinatedDeferredObjective } from './priorityAllocation';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import { buildTaskPolicyHorizonInputs, resolveTaskPricePlanning } from './taskPricePlanning';
import type { PriceHorizonEntry } from './policyHorizon';
import type { DeferredObjectivePriorityReservation } from './types';
import { resolveTaskRemainingWork, type AssessedTaskProgress } from './taskCompletion';
import { liveTaskPermissions } from './taskEvaluationProducer';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import {
  applySatisfiedTaskControl, buildBatteryLevelWaitDiagnostic, buildDiagnosticBase,
  buildWaitingForPlanDiagnostic, resolveBatteryLevelWaitReason, withUnavailableTrajectory,
} from './diagnosticFields';
import {
  buildDiagnosticWithPolicyHorizon, buildSatisfiedDiagnostic, buildSavedSatisfiedDiagnostic,
} from './allocationDiagnostic';
import { buildHorizonUnavailableDiagnostic, withAwaitingPricesPlanning } from './freshDiagnostic';
import type { FrozenReadInputs } from './frozenHorizonPlan';
import { resolveTaskPlanningFallback, taskReplanRequested, type TaskAllocationMode } from './taskPlanningTurns';
import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';

// The single-goal planner: one goal's diagnostic from its device, its prices
// and the reservations of the tasks ahead of it.

// A task whose device is in this cycle's roster.
type PresentDeferredObjective = CoordinatedDeferredObjective & { device: ObjectiveDeviceInput };

const hasDevice = (task: CoordinatedDeferredObjective): task is PresentDeferredObjective => task.device !== undefined;

const buildTaskDiagnosticBase = (
  snapshot: TaskEvaluationSnapshot,
  task: CoordinatedDeferredObjective,
): DeferredObjectiveDiagnostic => buildDiagnosticBase(
  task.deviceId, task.device, task.objective, snapshot,
);

function resolveSatisfiedDiagnostic(
  snapshot: TaskEvaluationSnapshot, task: CoordinatedDeferredObjective,
  progress: Extract<AssessedTaskProgress, { reasonCode: null }>,
  prices: PriceHorizonEntry[], allocation: TaskAllocationMode, saved: FrozenReadInputs | null,
): DeferredObjectiveDiagnostic {
  const { priceOptimizationEnabled, nowMs } = snapshot;
  if (saved && task.continuousHeating === 'started' && priceOptimizationEnabled
    && !taskReplanRequested(allocation, true, nowMs)) {
    return buildSavedSatisfiedDiagnostic(snapshot, task, progress, saved);
  }
  const satisfied = buildSatisfiedDiagnostic(snapshot, task, progress, prices);
  return applySatisfiedTaskControl(satisfied, task.objective, priceOptimizationEnabled, nowMs);
}

// One objective, given the reservations of the tasks ahead of it. Every caller
// goes through `buildDeferredObjectiveTaskResults`, which supplies that ledger.
export const buildDeferredObjectiveDiagnostic = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  task: CoordinatedDeferredObjective,
  higherPriorityReservations: readonly DeferredObjectivePriorityReservation[],
  allocation: TaskAllocationMode,
  progress: AssessedTaskProgress | undefined,
): DeferredObjectiveDiagnostic => {
  const { nowMs, profiles, activePlans } = snapshot;
  const { deviceId, objective } = task;
  // Built on the path that returns it; the policy-horizon path builds its own.
  if (!hasDevice(task)) {
    return withUnavailableTrajectory(buildTaskDiagnosticBase(snapshot, task), 'objective_missing_device');
  }

  if (progress === undefined) {
    return withUnavailableTrajectory(buildTaskDiagnosticBase(snapshot, task), 'objective_invalid_deadline');
  }
  const batteryLevelWait = resolveBatteryLevelWaitReason(objective, progress, snapshot.priceOptimizationEnabled, nowMs);
  if (batteryLevelWait) {
    return buildBatteryLevelWaitDiagnostic(
      buildTaskDiagnosticBase(snapshot, task), objective, progress, batteryLevelWait,
    );
  }
  const frozenFallback = resolveTaskPlanningFallback(task, snapshot, progress, allocation);
  if (frozenFallback === 'waiting_for_plan') {
    return buildWaitingForPlanDiagnostic(buildTaskDiagnosticBase(snapshot, task), objective, progress, 'replanning');
  }
  const horizonInputs = buildTaskPolicyHorizonInputs(
    snapshot, readers, task, higherPriorityReservations, allocation, frozenFallback,
  );
  const work = resolveTaskRemainingWork(progress.completion);
  if (progress.reasonCode === null && work === 'none') {
    return resolveSatisfiedDiagnostic(
      snapshot, task, progress, horizonInputs.priceHorizon, allocation, frozenFallback,
    );
  }

  const { horizonReason, replan } = resolveTaskPricePlanning(
    horizonInputs, allocation, frozenFallback, activePlans.plansByDeviceId[deviceId]?.latest,
  );
  // Price optimization turned OFF is a deliberate config state, not a transient data
  // gap: the deferred objective is price-dependent, so it goes inactive (the device
  // returns to normal control) — exactly as before C. We must NOT keep serving the
  // stale price-optimized commitment frozen here. Only a transient
  // `objective_missing_price_horizon` (SDK read gap) is served frozen below.
  if (horizonReason === 'objective_price_feature_disabled') {
    return buildHorizonUnavailableDiagnostic(
      buildTaskDiagnosticBase(snapshot, task), progress, horizonReason, task, profiles,
    );
  }
  if (task.commitment.kind === 'waiting' && horizonReason !== null) {
    return buildWaitingForPlanDiagnostic(buildTaskDiagnosticBase(snapshot, task), objective, progress, 'replanning');
  }
  if (!frozenFallback && horizonReason !== null) {
    // Bootstrap (or empty/all-elapsed commitment) with no usable horizon
    // (`objective_missing_price_horizon`): nothing to serve frozen, can't allocate → unknown.
    // Before the next day's prices are published this is the normal state of a task
    // due the next day, so the task still governs its device (`withAwaitingPricesPlanning`).
    return withAwaitingPricesPlanning(buildHorizonUnavailableDiagnostic(
      buildTaskDiagnosticBase(snapshot, task), progress, horizonReason, task, profiles,
    ), horizonInputs.priceHorizon, nowMs);
  }

  const continuity = isEvDevice(task.device) && readers.prefersContinuousCharging(deviceId);
  const scheduledTask = withChargingContinuity(task, continuity, readers.getPlanPriceCostDisplay);
  // A top-up is planned its remaining energy with the grants the task holds live.
  const planningTask = {
    ...scheduledTask, rescuePermissions: liveTaskPermissions(scheduledTask.objective, progress.completion),
  };
  // Serve frozen unless we are re-planning; `replan` already required the horizon
  // to be available, so the fresh path can build a usable policy horizon.
  // `frozenFallback` also covers a live step-ladder gap: when the fresh path cannot
  // allocate (no executable steps), a committed task is served frozen even on a
  // replan-due cycle — the replan is deferred, not the commitment dropped. Null
  // exactly when there is no commitment to serve.
  return buildDiagnosticWithPolicyHorizon(
    snapshot, planningTask, progress, horizonInputs, frozenFallback, replan,
  );
};
