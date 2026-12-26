import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { isTaskMet } from './taskCompletion';

/** Project the resolved completion into live reporting; never classify it again. */
export const reportTaskCompletionDiagnostic = (
  diagnostic: DeferredObjectiveDiagnostic,
): DeferredObjectiveDiagnostic => {
  const { completion } = diagnostic.evaluation;
  if (!isTaskMet(completion)) return diagnostic;
  const trajectory = { kind: 'resolved', status: 'satisfied' } as const;
  return completion.kind === 'accepted_near_target'
    ? { ...diagnostic, trajectory, reasonCode: 'objective_stalled_near_target' }
    : { ...diagnostic, trajectory };
};
