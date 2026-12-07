import { isInDeadlineReserve } from './deadline';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type { DeferredObjectiveProgressResolution } from './diagnosticProgress';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { DeferredObjectiveHorizonPlan } from './types';
import { resolveTaskCompletion } from './taskCompletion';
import { inactiveTaskEvaluation, type TaskEvaluation } from './taskEvaluation';

type KnownProgress = Extract<DeferredObjectiveProgressResolution, { reasonCode: null }>;

export const taskPermissionsForObjective = (
  objective: DeferredObjectiveSettingsEntry,
): TaskEvaluation['permissions'] => ({
  budgetExempt: objective.rescue?.exemptFromBudget === 'always',
  limitLowerPriority: objective.rescue?.limitLowerPriorityDevices === 'always',
  pauseLowerPriority: objective.rescue?.pauseLowerPriorityDevices === 'always',
});

/** Preserve trusted owner progress when policy cannot allocate a task. */
export const buildUnallocatedTaskEvaluation = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progress: DeferredObjectiveProgressResolution,
): TaskEvaluation => {
  const requestedTarget = resolveObjectiveTargetValue(objective);
  const inactive: TaskEvaluation = {
    ...inactiveTaskEvaluation(deviceId, objective.deadlineAtMs, requestedTarget),
    permissions: taskPermissionsForObjective(objective),
    targetControl: objective.kind === 'temperature'
      ? { kind: 'temperature', value: objective.targetTemperatureC }
      : { kind: 'none' },
  };
  if (progress.reasonCode !== null) return inactive;
  return {
    ...inactive,
    progress: { kind: 'known', value: progress.currentValue, direction: progress.progressDirection },
    completion: resolveTaskCompletion({ currentValue: progress.currentValue, requestedTarget,
      carLimitPercent: progress.carLimitPercent,
      direction: progress.progressDirection, thermalEvidence: { kind: 'none' } }),
  };
};

/**
 * A temperature task that cannot be allocated only because its device's energy
 * per degree is still unknown. Holding the device at its mode target would keep
 * it from ever running, and so from ever learning the rate; the task heats
 * toward its own target instead until the rate is known.
 */
export const buildLearningTaskEvaluation = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progress: KnownProgress,
): TaskEvaluation => {
  const unallocated = buildUnallocatedTaskEvaluation(deviceId, objective, progress);
  return unallocated.targetControl.kind === 'temperature'
    ? { ...unallocated, planning: { kind: 'learning' } }
    : unallocated;
};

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
  const recoveryPlan = { ...plan, currentHourClaim: 'claimed', runsOnAvailablePower: true } as const;
  return {
    ...diagnostic,
    horizonPlan: recoveryPlan,
    evaluation: { ...evaluation, planning: { kind: 'allocated', plan: recoveryPlan } },
  };
};
