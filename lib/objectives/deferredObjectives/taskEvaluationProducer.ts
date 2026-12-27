import { adjustCurrentClaim } from './currentHourClaim';
import { isInDeadlineReserve } from './deadline';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { DeferredObjectiveHorizonPlan } from './types';
import {
  assessTaskProgress, isTaskDeviceIdle, isTaskMet, type AssessedTaskProgress, type LiveTaskCompletion,
} from './taskCompletion';
import { inactiveTaskEvaluation, NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';

import { resolveObjectiveProgress, resolveReachableTargetValue } from './diagnosticProgress';
import type { CoordinatedDeferredObjective } from './priorityAllocation';
import type { TaskEvaluationReaders } from './taskEvaluationInputs';

type KnownProgress = Extract<AssessedTaskProgress, { reasonCode: null }>;

export const taskPermissionsForObjective = (
  objective: Pick<DeferredObjectiveSettingsEntry, 'rescue'>,
): TaskEvaluation['permissions'] => ({
  budgetExempt: objective.rescue?.exemptFromBudget === 'always',
  limitLowerPriority: objective.rescue?.limitLowerPriorityDevices === 'always',
  pauseLowerPriority: objective.rescue?.pauseLowerPriorityDevices === 'always',
});

/**
 * The rescue grants a task holds live: its standing grants, none once it counts
 * as met, and none while its device refuses energy (no rescue moves a device
 * that stopped on its own).
 */
export const liveTaskPermissions = (
  objective: Pick<DeferredObjectiveSettingsEntry, 'rescue'>,
  completion: LiveTaskCompletion,
): TaskEvaluation['permissions'] => (
  isTaskMet(completion) || isTaskDeviceIdle(completion) ? NO_TASK_PERMISSIONS : taskPermissionsForObjective(objective)
);

function taskTargetControl(objective: DeferredObjectiveSettingsEntry): TaskEvaluation['targetControl'] {
  if (objective.kind === 'temperature') return { kind: 'temperature', value: objective.targetTemperatureC };
  return objective.kind === 'ev_soc' ? { kind: 'ev_soc' } : { kind: 'none' };
}

/** Preserve trusted owner progress when policy cannot allocate a task. */
export const buildUnallocatedTaskEvaluation = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progress: AssessedTaskProgress,
): TaskEvaluation => {
  const requestedTarget = resolveObjectiveTargetValue(objective);
  const inactive: TaskEvaluation = {
    ...inactiveTaskEvaluation(deviceId, objective.deadlineAtMs, requestedTarget),
    permissions: liveTaskPermissions(objective, progress.completion),
    targetControl: taskTargetControl(objective),
  };
  if (progress.reasonCode !== null) return inactive;
  return {
    ...inactive,
    progress: { kind: 'known', value: progress.currentValue, direction: progress.progressDirection },
    completion: progress.completion,
  };
};

/**
 * A task that cannot be allocated only because its device's energy per unit is
 * still unknown. Holding the device at its mode target would keep it from ever
 * running, and so from ever learning the rate; the task runs toward its own
 * target instead until the rate is known.
 */
export const buildLearningTaskEvaluation = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progress: KnownProgress,
): TaskEvaluation => ({
  ...buildUnallocatedTaskEvaluation(deviceId, objective, progress),
  planning: { kind: 'learning' },
});

/** The allocation and owner inputs produce all operational facts together. */
export const buildAllocatedTaskEvaluation = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progress: KnownProgress,
  plan: DeferredObjectiveHorizonPlan,
): TaskEvaluation => ({
  ...buildUnallocatedTaskEvaluation(deviceId, objective, progress),
  planning: { kind: 'allocated', plan },
});

// Before the deadline, a released interval can still contribute on spare power.
// Keep the settled allocation and its future bookings as the forecast.
export const withDeadlineRecovery = (
  diagnostic: DeferredObjectiveDiagnostic, nowMs: number,
): DeferredObjectiveDiagnostic => {
  const { evaluation } = diagnostic;
  // Scheduled preparation keeps ordinary mode control outside its own claims.
  if (diagnostic.preparation !== undefined || evaluation.usesAvailablePower === true
    || evaluation.completion.kind !== 'unmet' || evaluation.planning.kind !== 'allocated'
    || !isInDeadlineReserve(nowMs, evaluation.deadlineAtMs)) return diagnostic;
  const { plan } = evaluation.planning;
  if (plan.departureHold === 'interim') return diagnostic;
  if (plan.currentHourClaim !== 'released' || plan.status === 'invalid' || plan.status === 'satisfied') {
    return diagnostic;
  }
  const recoveryPlan = adjustCurrentClaim(plan, { kind: 'deadline_recovery' });
  return {
    ...diagnostic,
    evaluation: { ...evaluation, planning: { kind: 'allocated', plan: recoveryPlan } },
  };
};

export type TaskProgressReaders = Pick<TaskEvaluationReaders,
  'getDeliveredEnergyKWh' | 'hasObservedTask' | 'getStallClassification' | 'getDeviceConstraint'>;

export const captureTaskProgress = (
  task: Pick<CoordinatedDeferredObjective, 'device' | 'deviceId' | 'objective'>,
  readers: TaskProgressReaders,
): AssessedTaskProgress | undefined => {
  const { device, deviceId, objective } = task;
  if (!device || !Number.isFinite(objective.deadlineAtMs) || objective.deadlineAtMs <= 0) return undefined;
  const progress = resolveObjectiveProgress(objective, device, readers.getDeliveredEnergyKWh);
  const evidence = objective.kind === 'temperature' && progress.reasonCode === null
    && readers.hasObservedTask(deviceId, objective) ? readers.getStallClassification(deviceId) : undefined;
  return assessTaskProgress(objective, progress, {
    reachableTarget: resolveReachableTargetValue(objective, device),
    atOwnLimit: readers.getDeviceConstraint(deviceId).kind === 'limit_reached',
    thermal: evidence === undefined ? { kind: 'none' } : { kind: 'accepted', evidence },
  });
};
