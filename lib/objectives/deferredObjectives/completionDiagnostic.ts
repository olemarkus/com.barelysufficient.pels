import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';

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
