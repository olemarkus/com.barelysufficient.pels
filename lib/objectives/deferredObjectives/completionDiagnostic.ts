import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { isTaskMet } from './taskCompletion';

// A device idle at a limit it does not report names that limit on a resolved
// plan, also in an hour the plan does not book, where delivery evidence records
// no blocker. A reported limit is told by the plan's car-limit overlay instead.
// An unresolved plan keeps its own reason (prices off, waiting for a plan).
/** Project the resolved completion into live reporting; never classify it again. */
export const reportTaskCompletionDiagnostic = (
  diagnostic: DeferredObjectiveDiagnostic,
): DeferredObjectiveDiagnostic => {
  const { completion } = diagnostic.evaluation;
  if (completion.kind === 'device_stopped') {
    return completion.stop.kind === 'limit_reached' && diagnostic.trajectory.kind === 'resolved'
      ? { ...diagnostic, reasonCode: 'objective_device_limit' } : diagnostic;
  }
  if (!isTaskMet(completion)) return diagnostic;
  const trajectory = { kind: 'resolved', status: 'satisfied' } as const;
  return completion.kind === 'accepted_near_target'
    ? { ...diagnostic, trajectory, reasonCode: 'objective_stalled_near_target' }
    : { ...diagnostic, trajectory };
};
