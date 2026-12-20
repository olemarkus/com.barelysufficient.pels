import type { SmartTaskHomeScope } from '../../../packages/contracts/src/smartTaskHomeScope';
import { buildObjectiveSignatureForEntry } from './activePlanSignature';
import type { StoredObjectiveEntry } from './goalIdentity';

export const TERMINAL_RELEASE_DISARM_GRACE_MS = 5 * 60 * 1000;

/** Validate a previously evaluated goal against the fresh, normalized entry. */
export function isEndingUserGoal(
  expected: StoredObjectiveEntry,
  current: StoredObjectiveEntry,
  nowMs: number,
): boolean {
  if (
    !current.enabled || !expected.enabled
    || current.preparation !== undefined || expected.preparation !== undefined
    || current.deadlineAtMs !== expected.deadlineAtMs
    || nowMs < current.deadlineAtMs
  ) return false;

  const expectedIdentity = expected.goalIdentity;
  const currentIdentity = current.goalIdentity;
  if (expectedIdentity === undefined || currentIdentity === undefined) {
    // Older entries have no revision. Compare their resolved goal and schedule.
    return expectedIdentity === undefined && currentIdentity === undefined
      && expected.scheduleSource?.id === current.scheduleSource?.id
      && buildObjectiveSignatureForEntry(expected, 'unknown') === buildObjectiveSignatureForEntry(current, 'unknown');
  }
  return expectedIdentity.id === currentIdentity.id && expectedIdentity.revision === currentIdentity.revision;
}

export type DeadlineControl = 'standing' | 'manual' | 'preparation' | 'needs_fallback' | 'unavailable';

type DeadlineControlFacts = {
  scope: SmartTaskHomeScope;
  managed: boolean;
  control: DeadlineControl;
};

type DeadlineAction =
  | { kind: 'wait_without_fallback' }
  | { kind: 'disarm_without_fallback' }
  | { kind: 'attempt_fallback'; graceElapsed: boolean };

/** Decide whether a verified ending goal may request terminal convergence. */
export function resolveDeadlineAction(
  ending: StoredObjectiveEntry,
  authority: DeadlineControlFacts,
  nowMs: number,
): DeadlineAction {
  const graceElapsed = nowMs - ending.deadlineAtMs >= TERMINAL_RELEASE_DISARM_GRACE_MS;
  if (authority.scope === 'sub_home' || authority.scope === 'source_device') {
    return { kind: 'disarm_without_fallback' };
  }
  if (authority.scope === 'unavailable' || (authority.managed && authority.control === 'unavailable')) {
    return graceElapsed ? { kind: 'disarm_without_fallback' } : { kind: 'wait_without_fallback' };
  }
  if (authority.managed && authority.control === 'needs_fallback') {
    return { kind: 'attempt_fallback', graceElapsed };
  }
  return { kind: 'disarm_without_fallback' };
}

export type DeadlineFallbackResult = 'settled' | 'pending' | 'unavailable' | 'undriveable';

/** Keep a retrying executor lease only while an authorized release is in progress. */
export const resolveDeadlineFallbackResult = (
  attempt: Extract<DeadlineAction, { kind: 'attempt_fallback' }>,
  result: DeadlineFallbackResult,
): 'disarm' | 'wait_with_fallback' | 'wait_without_fallback' => {
  if (result === 'settled' || attempt.graceElapsed) return 'disarm';
  return result === 'pending' ? 'wait_with_fallback' : 'wait_without_fallback';
};
