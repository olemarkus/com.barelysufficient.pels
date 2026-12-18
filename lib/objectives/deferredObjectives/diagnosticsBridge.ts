import {
  buildDeferredObjectiveTaskResults,
  type TaskEvaluationTurn,
  type TaskEvaluationReaders,
  type TaskEvaluationSnapshot,
} from './taskEvaluationCoordinator';

export {
  buildDeferredObjectiveTaskResults,
  type TaskEvaluationReport,
  type TaskEvaluationTurn,
  type TaskEvaluationReaders,
  type TaskEvaluationSnapshot,
  type TaskEvaluationSource,
} from './taskEvaluationCoordinator';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';

export type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
export { progressCurrentValue } from './diagnosticFields';
export { reportTaskCompletionDiagnostic }
  from './completionDiagnostic';
export { emitDeferredObjectiveDiagnostics, type DeferredObjectiveAnnounce } from './diagnosticAnnounce';

/** Reporting consumes task results; operational decisions were already established. */
export const buildDeferredObjectiveDiagnostics = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  lane: TaskEvaluationTurn,
): DeferredObjectiveDiagnostic[] => buildDeferredObjectiveTaskResults(snapshot, readers, lane)
  .map((result) => result.diagnostic);
