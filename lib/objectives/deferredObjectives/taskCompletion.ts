import type { StallEvidence } from '../../../packages/contracts/src/idleClassification';
import type { TaskDeviceConstraint } from '../../../packages/contracts/src/taskDelivery';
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

/**
 * The device sits at its own limit short of the requested target. The task is
 * not met by it; it reads device idle and holds no rescue grants while the
 * device stays there.
 * - `reported_limit`: the reading reached a limit the device reports below the
 *   target, which caps the reachable target the task is planned to.
 * - `limit_reached`: the device's owner reports it idle at a limit it does not
 *   report (`TaskDeviceConstraint`). A device that stops for another reason of
 *   its own is not at a limit; delivery evidence reports that stop.
 */
export type TaskDeviceStop = { kind: 'reported_limit' } | Extract<TaskDeviceConstraint, { kind: 'limit_reached' }>;

export type TaskCompletion =
  | { kind: 'unmet' }
  | { kind: 'device_idle' }
  | { kind: 'device_stopped'; stop: TaskDeviceStop }
  | { kind: 'target_reached' }
  | { kind: 'accepted_near_target'; evidence: StallEvidence };

export type LiveTaskCompletion = TaskCompletion | { kind: 'inactive' };

/**
 * Whether the task counts as met: its reading reached the target, or the
 * observer accepted the heater parked in its band around the target. A device
 * that stopped short of the target never counts. Status, history, Flow and the
 * hold cause follow this answer. It is answered independently of
 * `resolveTaskRemainingWork`.
 */
export const isTaskMet = (completion: LiveTaskCompletion): boolean => {
  switch (completion.kind) {
    case 'target_reached':
    case 'accepted_near_target':
      return true;
    case 'unmet':
    case 'device_idle':
    case 'device_stopped':
    case 'inactive':
      return false;
    default: return completion satisfies never;
  }
};

/** The device stopped taking energy short of the target: by its own report, or by the delivery overlay. */
export const isTaskDeviceIdle = (completion: LiveTaskCompletion): boolean => (
  completion.kind === 'device_stopped' || completion.kind === 'device_idle'
);

/**
 * The work left to plan, book and serve, answered from the resolved completion
 * independently of `isTaskMet`:
 * - `none`: the reachable target is reached (the target, or a limit the device
 *   reports below it). Nothing is planned or booked.
 * - `top_up`: accepted near its target with units still to go. It is planned that
 *   remaining energy, and its bookings are top-ups.
 * - `ordinary`: unmet, idle, or progress not known; its work stands as planned.
 */
export type TaskRemainingWork = 'none' | 'top_up' | 'ordinary';

export const resolveTaskRemainingWork = (completion: LiveTaskCompletion): TaskRemainingWork => {
  switch (completion.kind) {
    case 'target_reached':
      return 'none';
    case 'device_stopped':
      return completion.stop.kind === 'reported_limit' ? 'none' : 'ordinary';
    case 'accepted_near_target':
      return 'top_up';
    case 'unmet':
    case 'device_idle':
    case 'inactive':
      return 'ordinary';
    default: return completion satisfies never;
  }
};

/** What the device's owners report toward completion, read once with the progress (`captureTaskProgress`). */
export type TaskDeviceEvidence = {
  /** The target the device can reach (`resolveReachableTargetValue`): the requested one, or a reported cap below it. */
  reachableTarget: number;
  /** The device's own report of a stop (`TaskDeviceConstraint`); completion reads only `limit_reached`. */
  constraint: TaskDeviceConstraint;
  /** The observer's accepted near-target band, for a temperature task. */
  thermal: { kind: 'none' } | { kind: 'accepted'; evidence: StallEvidence };
};

/** Known progress and the device's evidence, resolved by their owners. */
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
  direction: ObjectiveProgressDirection;
  device: TaskDeviceEvidence;
};

const isShortOf = (value: number, target: number, direction: ObjectiveProgressDirection): boolean => (
  direction === 'decreasing' ? value > target : value < target
);

/**
 * Completion follows the requested obligation, independent of forecasting and
 * device type. Whether the reachable target is reached is the progress owner's
 * answer (`remainingUnits`), so completion and planning never disagree; when
 * that target is a limit the device reports below the requested one, the device
 * stopped there.
 */
export const resolveTaskCompletion = (input: TaskCompletionInput): TaskCompletion => {
  const { device, requestedTarget, direction } = input;
  if (input.remainingUnits <= 0) {
    return isShortOf(device.reachableTarget, requestedTarget, direction)
      && isShortOf(input.currentValue, requestedTarget, direction)
      ? { kind: 'device_stopped', stop: { kind: 'reported_limit' } } : { kind: 'target_reached' };
  }
  if (device.thermal.kind === 'accepted'
    && stallEvidenceCoversTarget(device.thermal.evidence, requestedTarget, direction)) {
    return { kind: 'accepted_near_target', evidence: device.thermal.evidence };
  }
  if (device.constraint.kind === 'limit_reached') return { kind: 'device_stopped', stop: device.constraint };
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
  device: TaskDeviceEvidence,
): AssessedTaskProgress {
  if (progress.reasonCode !== null) return { ...progress, completion: { kind: 'inactive' } };
  const completion = resolveTaskCompletion({
    currentValue: progress.currentValue,
    requestedTarget: resolveObjectiveTargetValue(objective),
    remainingUnits: progress.remainingUnits,
    direction: progress.progressDirection,
    device: objective.kind === 'temperature' ? device : { ...device, thermal: { kind: 'none' } },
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
  /**
   * The last reading had the device stopped short of the target at its own
   * limit (`device_stopped`); an unreadable reading keeps it. Saved with the
   * run's metered state, so a restart keeps it until the next reading.
   */
  deviceStopped: boolean;
};

const EMPTY_RECORDED_COMPLETION: RecordedTaskCompletion = {
  satisfied: false,
  trustedUnmetSinceStart: false,
  metAtMs: null,
  metReason: null,
  finalProgressValue: null,
  finalProgressDirection: 'unknown',
  deviceStopped: false,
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
  const satisfied = plateau || preserveAccepted || completion.kind === 'target_reached';
  const trustedUnmet = progress.kind === 'known' && completion.kind !== 'inactive' && !isTaskMet(completion);
  let metReason: DeferredObjectivePlanMetReason | null = null;
  if (plateau) metReason = 'stalled';
  else if (preserveAccepted) metReason = remembered.metReason;
  return {
    satisfied,
    trustedUnmetSinceStart: remembered.trustedUnmetSinceStart || trustedUnmet,
    metAtMs: satisfied ? (remembered.metAtMs ?? nowMs) : null,
    metReason,
    ...recordFinalProgress(remembered, progress, remembered.satisfied && plateau),
    deviceStopped: completion.kind === 'inactive' ? remembered.deviceStopped : completion.kind === 'device_stopped',
  };
}

export type SavedTaskCompletion = Omit<
  RecordedTaskCompletion, 'satisfied' | 'trustedUnmetSinceStart' | 'metAtMs' | 'deviceStopped'
> & {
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
  return idleThroughDeadline ? 'device_idle' : 'missed';
}
