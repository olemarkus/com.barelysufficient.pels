import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { buildObjectiveSignatureForEntry, samePreparationOrigin } from './activePlanSignature';

export type GoalIdentity = Readonly<{
  version: 1;
  id: string;
  revision: number;
  startsAtMs: number;
}>;

/** Older rows can lack a recorded start and identity. */
export type StoredObjectiveEntry = DeferredObjectiveSettingsEntry & { goalIdentity?: GoalIdentity };

const isGoalStart = (startsAtMs: unknown, deadlineAtMs: number): startsAtMs is number => (
  isFiniteNumber(startsAtMs) && startsAtMs >= 0
  && Number.isFinite(deadlineAtMs) && startsAtMs < deadlineAtMs
);

export function readGoalIdentity(raw: unknown, deadlineAtMs: number): GoalIdentity | undefined {
  if (!isUnknownRecord(raw)) return undefined;
  const { version, id, revision, startsAtMs } = raw;
  if (version !== 1 || typeof id !== 'string' || !id || id !== id.trim()
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
    || !isGoalStart(startsAtMs, deadlineAtMs)) return undefined;
  return { version, id, revision, startsAtMs };
}

export const isSameGoalObligation = (
  a: DeferredObjectiveSettingsEntry,
  b: DeferredObjectiveSettingsEntry,
): boolean => (
  a.kind === b.kind
  && a.deadlineAtMs === b.deadlineAtMs
  && a.scheduleSource?.id === b.scheduleSource?.id
  && samePreparationOrigin(a.preparation, b.preparation)
);

/** Keep the window for revisions of the same obligation. The writer supplies a new ID at creation. */
export function resolveGoalIdentity(
  previous: StoredObjectiveEntry | undefined,
  entry: DeferredObjectiveSettingsEntry,
  nowMs: number,
  newId: string,
): GoalIdentity | undefined {
  if (entry.preparation !== undefined) return undefined;
  if (!previous || !isSameGoalObligation(previous, entry)) {
    if (!isGoalStart(nowMs, entry.deadlineAtMs)) return undefined;
    return { version: 1, id: newId, revision: 1, startsAtMs: nowMs };
  }
  const { goalIdentity } = previous;
  if (!goalIdentity) return undefined;
  const unchanged = entry.enabled === previous.enabled
    && buildObjectiveSignatureForEntry(entry, 'unknown') === buildObjectiveSignatureForEntry(previous, 'unknown');
  return unchanged ? goalIdentity : { ...goalIdentity, revision: goalIdentity.revision + 1 };
}
