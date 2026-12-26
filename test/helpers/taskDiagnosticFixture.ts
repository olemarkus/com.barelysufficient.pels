import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { inactiveTaskEvaluation, plannedTaskPlan, type TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { resolveTaskCompletion, type TaskCompletion } from '../../lib/objectives/deferredObjectives/taskCompletion';

import type { DeferredObjectiveHorizonPlan } from '../../lib/objectives/deferredObjectives/types';
import type { ObjectiveProgressDirection } from '../../lib/objectives/types';

/** What a plain reading leaves to go, as the progress owner resolves it with no session high. */
export const remainingToTarget = (
  currentValue: number, targetValue: number, direction: ObjectiveProgressDirection,
): number => Math.max(0, direction === 'increasing' ? targetValue - currentValue : currentValue - targetValue);

type Fixture = Omit<DeferredObjectiveDiagnostic, 'evaluation'> & {
  deadlineAtMs: number;
  horizonPlan?: DeferredObjectiveHorizonPlan;
};

export const readDiagnosticPlan = (diagnostic: DeferredObjectiveDiagnostic | undefined) => (
  diagnostic && plannedTaskPlan(diagnostic.evaluation)
);

/** Resolve synthetic fixture inputs once; production decisions never read these reports. */
export const withTaskDiagnosticFixture = <T extends Fixture>({
  deadlineAtMs, horizonPlan, ...diagnostic
}: T): Omit<T, 'deadlineAtMs' | 'horizonPlan'> & { evaluation: TaskEvaluation } => {
  const evaluation = inactiveTaskEvaluation(diagnostic.deviceId, deadlineAtMs, diagnostic.targetValue);
  const progressValid = diagnostic.currentValue !== null && diagnostic.progressDirection !== 'unknown'
    && !['objective_invalid_session', 'objective_missing_temperature', 'objective_progress_stale'].includes(diagnostic.reasonCode);
  if (progressValid && diagnostic.currentValue !== null && diagnostic.progressDirection !== 'unknown') {
    evaluation.progress = { kind: 'known', value: diagnostic.currentValue, direction: diagnostic.progressDirection };
    evaluation.completion = resolveTaskCompletion({ currentValue: diagnostic.currentValue,
      requestedTarget: diagnostic.targetValue,
      remainingUnits: remainingToTarget(diagnostic.currentValue, diagnostic.targetValue, diagnostic.progressDirection),
      direction: diagnostic.progressDirection,
      device: { reachableTarget: diagnostic.targetValue, constraint: { kind: 'none' }, thermal: { kind: 'none' } } });
  }
  if (horizonPlan && diagnostic.trajectory.kind === 'resolved' && diagnostic.trajectory.status !== 'invalid') {
    evaluation.planning = { kind: 'allocated', plan: horizonPlan };
  }
  evaluation.targetControl = diagnostic.objectiveKind === 'temperature'
    ? { kind: 'temperature', value: diagnostic.targetValue } : { kind: 'none' };
  return { ...diagnostic, evaluation };
};

/** A synthetic completion for consumers that receive an already accepted verdict. */
export const acceptedThermalCompletion: Extract<TaskCompletion, { kind: 'accepted_near_target' }> = {
  kind: 'accepted_near_target',
  evidence: { classification: 'near_target_idle', classifiedAgainstTargetValue: 65, temperatureGapC: 3 },
};
