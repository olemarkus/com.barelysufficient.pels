import { isTaskSatisfied, resolveTaskCompletion } from './taskCompletion';
import { NO_TASK_PERMISSIONS, type TaskEvaluation } from './taskEvaluation';
import type {
  DeferredObjectiveDiagnostic, DeferredObjectiveStallClassificationReader,
} from './diagnosticTypes';

/**
 * Resolve completion from owner-observed progress and evidence for this obligation.
 * Allocation is independent: a task can complete before prices allow a schedule.
 * The caller's observed-task gate prevents a replacement inheriting the device's
 * previous classifier verdict.
 */
export const completionFromEvaluation = (
  evaluation: TaskEvaluation,
  getStallClassification: DeferredObjectiveStallClassificationReader,
  hasObservedTask: boolean,
): TaskEvaluation['completion'] => {
  const { progress } = evaluation;
  if (progress.kind === 'unobserved' || !hasObservedTask
    || evaluation.targetControl.kind !== 'temperature') return evaluation.completion;
  const evidence = getStallClassification(evaluation.deviceId);
  if (evidence === undefined) return evaluation.completion;
  return resolveTaskCompletion({
    currentValue: progress.value,
    requestedTarget: evaluation.requestedTarget,
    direction: progress.direction,
    thermalEvidence: { kind: 'accepted', evidence },
  });
};

/**
 * Settle the evaluation on its accepted completion. A satisfied task's rescue
 * permissions back an obligation it has met, so it holds none of them.
 */
export const withAcceptedCompletion = (
  evaluation: TaskEvaluation,
  completion: TaskEvaluation['completion'],
): TaskEvaluation => ({
  ...evaluation,
  completion,
  permissions: isTaskSatisfied(completion) ? NO_TASK_PERMISSIONS : evaluation.permissions,
});

/**
 * The rescue permissions a task may plan with. Acceptance is resolved from the
 * same evidence the coordinator later settles the evaluation on, so a task the
 * observer accepted near its target plans its top-ups with none.
 */
export const withPlanningPermissions = <T extends { rescuePermissions: TaskEvaluation['permissions'] }>(
  task: T,
  unallocated: TaskEvaluation,
  getStallClassification: DeferredObjectiveStallClassificationReader,
  hasObservedTask: boolean,
): T => (
  isTaskSatisfied(completionFromEvaluation(unallocated, getStallClassification, hasObservedTask))
    ? { ...task, rescuePermissions: NO_TASK_PERMISSIONS }
    : task
);

/** Project the evaluation's rescue permissions into the diagnostic's applied flags. */
export const reportAppliedPermissions = (
  evaluation: TaskEvaluation,
): Pick<DeferredObjectiveDiagnostic,
  'budgetExemptApplied' | 'limitLowerPriorityApplied' | 'pauseLowerPriorityApplied'> => ({
  budgetExemptApplied: evaluation.permissions.budgetExempt
    && evaluation.planning.kind === 'allocated' && evaluation.planning.plan.currentHourClaim === 'claimed'
    && evaluation.planning.plan.runsOnAvailablePower !== true,
  limitLowerPriorityApplied: evaluation.permissions.limitLowerPriority,
  pauseLowerPriorityApplied: evaluation.permissions.pauseLowerPriority,
});

/** Project the resolved completion into live reporting; never classify it again. */
export const reportTaskCompletionDiagnostic = (
  diagnostic: DeferredObjectiveDiagnostic,
): DeferredObjectiveDiagnostic => {
  const { completion } = diagnostic.evaluation;
  if (completion.kind === 'accepted_near_target') {
    return { ...diagnostic, trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'objective_stalled_near_target' };
  }
  if (completion.kind === 'target_reached' || completion.kind === 'car_limit_reached') {
    return { ...diagnostic, trajectory: { kind: 'resolved', status: 'satisfied' } };
  }
  return diagnostic;
};
