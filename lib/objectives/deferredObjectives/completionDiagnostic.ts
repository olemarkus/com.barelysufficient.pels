import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';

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
