import type { StallEvidence } from '../../../packages/contracts/src/idleClassification';
import type {
  DeferredObjectiveSettingsEntry, DeferredObjectiveSettingsKind,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  DeferredObjectivePlanMetReason, DeferredObjectivePlanTerminalOutcome,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type { DeferredObjectiveProgressResolution } from './types';
import type { ObjectiveProgressDirection, ObjectiveProgressDirectionRead } from '../types';
import { stallEvidenceCoversTarget } from '../stallEvidence';

export type TaskCompletion =
  | { kind: 'unmet' }
  | { kind: 'device_idle' }
  | { kind: 'target_reached' }
  | { kind: 'car_limit_reached' }
  | { kind: 'accepted_near_target'; evidence: StallEvidence };

export type LiveTaskCompletion = TaskCompletion | { kind: 'inactive' };

/**
 * Whether the task counts as met: its reading reached the target, the car
 * stopped at its own charge limit, or the observer accepted the heater parked
 * in its band around the target. Status, history, Flow, the hold cause and the
 * task's live rescue grants follow this answer. It is answered independently
 * of `resolveTaskRemainingWork`.
 */
export const isTaskMet = (completion: LiveTaskCompletion): boolean => {
  switch (completion.kind) {
    case 'target_reached':
    case 'car_limit_reached':
    case 'accepted_near_target':
      return true;
    case 'unmet':
    case 'device_idle':
    case 'inactive':
      return false;
    default: return completion satisfies never;
  }
};

/**
 * The work left to plan, book and serve, answered from the resolved completion
 * independently of `isTaskMet`:
 * - `none`: the target, or the car's own charge limit, is reached. Nothing is planned or booked.
 * - `top_up`: accepted near its target with units still to go. It is planned that
 *   remaining energy, and its bookings are top-ups.
 * - `ordinary`: unmet, idle, or progress not known; its work stands as planned.
 */
export type TaskRemainingWork = 'none' | 'top_up' | 'ordinary';

export const resolveTaskRemainingWork = (completion: LiveTaskCompletion): TaskRemainingWork => {
  switch (completion.kind) {
    case 'target_reached':
    case 'car_limit_reached':
      return 'none';
    case 'accepted_near_target':
      return 'top_up';
    case 'unmet':
    case 'device_idle':
    case 'inactive':
      return 'ordinary';
    default: return completion satisfies never;
  }
};

/** Known progress and eligible observer evidence, resolved by the input owner. */
export type TaskCompletionInput = {
  currentValue: number;
  requestedTarget: number;
  /**
   * What the progress owner says is still to go to the reachable target
   * (`resolveObjectiveProgress`); 0 is its answer that the target is reached.
   * For a percentage task that answer holds a car that reached its target
   * through a dip within the charge-target resume margin.
   */
  remainingUnits: number;
  /** An EV task's car charge limit below the requested target; the task is met there. */
  carLimitPercent?: number;
  direction: ObjectiveProgressDirection;
  thermalEvidence: { kind: 'none' } | { kind: 'accepted'; evidence: StallEvidence };
};

/**
 * Completion follows the requested obligation, capped only by an EV car's own
 * charge limit, independent of forecasting and device type. Whether the
 * reachable target is reached is the progress owner's answer
 * (`remainingUnits`), so completion and planning never disagree.
 */
export const resolveTaskCompletion = (input: TaskCompletionInput): TaskCompletion => {
  if (input.remainingUnits <= 0) {
    return input.carLimitPercent !== undefined && input.currentValue < input.requestedTarget
      ? { kind: 'car_limit_reached' } : { kind: 'target_reached' };
  }
  if (input.thermalEvidence.kind === 'accepted'
    && stallEvidenceCoversTarget(input.thermalEvidence.evidence, input.requestedTarget, input.direction)) {
    return { kind: 'accepted_near_target', evidence: input.thermalEvidence.evidence };
  }
  return { kind: 'unmet' };
};

export type TaskProgress =
  | { kind: 'unobserved' }
  | { kind: 'known'; value: number; direction: ObjectiveProgressDirection };

export type AssessedTaskProgress =
  | (Extract<DeferredObjectiveProgressResolution, { reasonCode: null }> & { completion: TaskCompletion })
  | (Exclude<DeferredObjectiveProgressResolution, { reasonCode: null }> & { completion: { kind: 'inactive' } });

/** Classify the captured reading once, before planning or diagnostic retries. */
export function assessTaskProgress(
  objective: DeferredObjectiveSettingsEntry,
  progress: DeferredObjectiveProgressResolution,
  thermalEvidence: TaskCompletionInput['thermalEvidence'],
): AssessedTaskProgress {
  if (progress.reasonCode !== null) return { ...progress, completion: { kind: 'inactive' } };
  const completion = resolveTaskCompletion({
    currentValue: progress.currentValue,
    requestedTarget: resolveObjectiveTargetValue(objective),
    remainingUnits: progress.remainingUnits,
    carLimitPercent: progress.carLimitPercent,
    direction: progress.progressDirection,
    thermalEvidence: objective.kind === 'temperature' ? thermalEvidence : { kind: 'none' },
  });
  return { ...progress, completion };
}

export type RecordedTaskCompletion = {
  satisfied: boolean;
  trustedUnmetSinceStart: boolean;
  metAtMs: number | null;
  metReason: DeferredObjectivePlanMetReason | null;
  finalProgressValue: number | null;
  finalProgressDirection: ObjectiveProgressDirectionRead;
};

const recordedMetReason = (
  plateau: boolean,
  carLimit: boolean,
  preserved: DeferredObjectivePlanMetReason | null,
): DeferredObjectivePlanMetReason | null => {
  if (plateau) return 'stalled';
  if (carLimit) return 'observed_limit';
  return preserved;
};

const EMPTY_RECORDED_COMPLETION: RecordedTaskCompletion = {
  satisfied: false,
  trustedUnmetSinceStart: false,
  metAtMs: null,
  metReason: null,
  finalProgressValue: null,
  finalProgressDirection: 'unknown',
};

const recordFinalProgress = (
  remembered: RecordedTaskCompletion,
  progress: TaskProgress,
  preservePlateau: boolean,
): Pick<RecordedTaskCompletion, 'finalProgressValue' | 'finalProgressDirection'> => (
  preservePlateau || progress.kind === 'unobserved'
    ? { finalProgressValue: remembered.finalProgressValue, finalProgressDirection: remembered.finalProgressDirection }
    : { finalProgressValue: progress.value, finalProgressDirection: progress.direction }
);

/** A first observation cannot accept thermal evidence from the previous goal. */
export function recordTaskCompletion(
  previous: RecordedTaskCompletion | undefined,
  completion: LiveTaskCompletion,
  progress: TaskProgress,
  nowMs: number,
): RecordedTaskCompletion {
  const remembered = previous ?? EMPTY_RECORDED_COMPLETION;
  const plateau = previous !== undefined && completion.kind === 'accepted_near_target';
  const preserveAccepted = remembered.satisfied && completion.kind === 'inactive';
  const carLimit = completion.kind === 'car_limit_reached';
  const satisfied = plateau || preserveAccepted || carLimit || completion.kind === 'target_reached';
  const trustedUnmet = progress.kind === 'known' && (completion.kind === 'unmet' || completion.kind === 'device_idle');
  const metReason = recordedMetReason(plateau, carLimit, preserveAccepted ? remembered.metReason : null);
  return {
    satisfied,
    trustedUnmetSinceStart: remembered.trustedUnmetSinceStart || trustedUnmet,
    metAtMs: satisfied ? (remembered.metAtMs ?? nowMs) : null,
    metReason,
    ...recordFinalProgress(remembered, progress, remembered.satisfied && plateau),
  };
}

export type SavedTaskCompletion = Omit<RecordedTaskCompletion, 'satisfied' | 'trustedUnmetSinceStart' | 'metAtMs'> & {
  objectiveKind: DeferredObjectiveSettingsKind;
  targetValue: number;
  metAtMs: number;
};

/** Resume only the matching obligation and honor regressions seen before a delayed store recovery. */
export function restoreTaskCompletion(
  record: RecordedTaskCompletion & Pick<SavedTaskCompletion, 'objectiveKind' | 'targetValue'>,
  saved: SavedTaskCompletion | undefined,
  completion: LiveTaskCompletion | undefined,
): Partial<RecordedTaskCompletion> {
  if (saved === undefined || record.trustedUnmetSinceStart
    || saved.targetValue !== record.targetValue || saved.objectiveKind !== record.objectiveKind) return {};
  const preservePlateau = completion?.kind === 'accepted_near_target' || record.metReason === 'stalled';
  if (preservePlateau) {
    return {
      satisfied: true,
      metAtMs: saved.metAtMs,
      metReason: 'stalled',
      finalProgressValue: saved.finalProgressValue,
      finalProgressDirection: saved.finalProgressDirection,
    };
  }
  return {
    satisfied: true,
    metAtMs: saved.metAtMs,
    metReason: record.satisfied ? record.metReason : saved.metReason,
    finalProgressValue: record.finalProgressValue ?? saved.finalProgressValue,
    finalProgressDirection: record.finalProgressDirection === 'unknown'
      ? saved.finalProgressDirection : record.finalProgressDirection,
  };
}

export type GoalEndReason = 'deadline_passed' | 'replaced' | 'abandoned';

type FinalTaskProgress = Pick<RecordedTaskCompletion, 'finalProgressValue' | 'finalProgressDirection' | 'satisfied'>
  & Pick<SavedTaskCompletion, 'objectiveKind' | 'targetValue'>;

/**
 * The smallest meaningful progress change for each unit. A finished run may
 * be accepted within this tolerance (owner ruling 2026-12-12).
 */
export const TASK_PROGRESS_TOLERANCE: Readonly<Record<DeferredObjectiveSettingsKind, number>> = {
  ev_soc: 1,
  energy: 0.1,
  temperature: 0.5,
};

// Preserve an exact tolerance through floating-point subtraction.
const FLOAT_SLACK = 1e-9;

const endedNearTarget = (record: FinalTaskProgress, finalValue: number): boolean => {
  if (record.objectiveKind === 'energy' && finalValue <= 0) return false;
  const tolerance = TASK_PROGRESS_TOLERANCE[record.objectiveKind] + FLOAT_SLACK;
  if (record.finalProgressDirection === 'increasing') return record.targetValue - finalValue <= tolerance;
  if (record.finalProgressDirection === 'decreasing') return finalValue - record.targetValue <= tolerance;
  return false;
};

export function resolveTaskOutcome(
  record: FinalTaskProgress,
  reason: GoalEndReason,
  idleThroughDeadline: boolean,
): DeferredObjectivePlanTerminalOutcome {
  const { finalProgressValue } = record;
  if (record.satisfied || (finalProgressValue !== null && endedNearTarget(record, finalProgressValue))) return 'met';
  if (reason !== 'deadline_passed') return reason;
  if (finalProgressValue === null) return 'abandoned';
  return record.objectiveKind === 'energy' && finalProgressValue < record.targetValue && idleThroughDeadline
    ? 'device_idle' : 'missed';
}
