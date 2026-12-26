import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { isTaskMet, type TaskDeviceStop } from './taskCompletion';

// The device's own stop names itself on a resolved plan, also in an hour the
// plan does not book, where delivery evidence records no blocker. A reported
// limit is told by the plan's car-limit overlay instead. An unresolved plan
// keeps its own reason (prices off, waiting for a plan).
const resolveDeviceStopReason = (stop: TaskDeviceStop): DeferredObjectiveDiagnostic['reasonCode'] | null => {
  if (stop.kind === 'reported_limit') return null;
  if (stop.kind === 'limit_reached') return 'objective_device_limit';
  return stop.cause === 'device_schedule' ? 'objective_device_schedule' : 'objective_not_accepting_energy';
};

/** Project the resolved completion into live reporting; never classify it again. */
export const reportTaskCompletionDiagnostic = (
  diagnostic: DeferredObjectiveDiagnostic,
): DeferredObjectiveDiagnostic => {
  const { completion } = diagnostic.evaluation;
  if (completion.kind === 'device_stopped') {
    if (diagnostic.trajectory.kind !== 'resolved') return diagnostic;
    const reasonCode = resolveDeviceStopReason(completion.stop);
    return reasonCode === null ? diagnostic : { ...diagnostic, reasonCode };
  }
  if (!isTaskMet(completion)) return diagnostic;
  const trajectory = { kind: 'resolved', status: 'satisfied' } as const;
  return completion.kind === 'accepted_near_target'
    ? { ...diagnostic, trajectory, reasonCode: 'objective_stalled_near_target' }
    : { ...diagnostic, trajectory };
};
