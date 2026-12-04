import type { StallEvidence } from '../../../packages/contracts/src/idleClassification';
import type { ObjectiveProgressDirection } from '../types';
import { stallEvidenceCoversTarget } from '../stallEvidence';

export type TaskCompletion =
  | { kind: 'unmet' }
  | { kind: 'device_idle' }
  | { kind: 'target_reached' }
  | { kind: 'car_limit_reached' }
  | { kind: 'accepted_near_target' };

/** The task has met its obligation: by reading, or by the observer's accepted near-target hold. */
export const isTaskSatisfied = (completion: TaskCompletion | { kind: 'inactive' }): boolean => (
  completion.kind === 'target_reached' || completion.kind === 'car_limit_reached'
  || completion.kind === 'accepted_near_target'
);

/** Known progress and eligible observer evidence, resolved by the input owner. */
export type TaskCompletionInput = {
  currentValue: number;
  requestedTarget: number;
  /** An EV task's car charge limit below the requested target; the task is met there. */
  carLimitPercent?: number;
  direction: ObjectiveProgressDirection;
  thermalEvidence: { kind: 'none' } | { kind: 'accepted'; evidence: StallEvidence };
};

/**
 * Completion follows the requested obligation, capped only by an EV car's own
 * charge limit, independent of forecasting and device type.
 */
export const resolveTaskCompletion = (input: TaskCompletionInput): TaskCompletion => {
  const reached = input.direction === 'increasing'
    ? input.currentValue >= input.requestedTarget
    : input.currentValue <= input.requestedTarget;
  if (reached) return { kind: 'target_reached' };
  if (input.carLimitPercent !== undefined && input.currentValue >= input.carLimitPercent) {
    return { kind: 'car_limit_reached' };
  }
  if (input.thermalEvidence.kind === 'accepted'
    && stallEvidenceCoversTarget(input.thermalEvidence.evidence, input.requestedTarget, input.direction)) {
    return { kind: 'accepted_near_target' };
  }
  return { kind: 'unmet' };
};
