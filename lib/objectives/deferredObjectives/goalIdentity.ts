import { createHash } from 'node:crypto';
import type { LegacyEnergyCredit } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { buildObjectiveSignatureForEntry, samePreparationOrigin } from './activePlanSignature';

export type GoalIdentity = Readonly<{
  version: 1;
  id: string;
  revision: number;
  runRevision?: number;
  startsAtMs: number;
  legacyEnergyCredit?: LegacyEnergyCredit;
}>;

/** Older rows can lack a recorded start and identity. */
export type StoredObjectiveEntry = DeferredObjectiveSettingsEntry & { goalIdentity?: GoalIdentity };

export const matchesGoalRevision = (
  { goalIdentity }: StoredObjectiveEntry, expected: GoalIdentity | undefined,
): boolean => (
  expected !== undefined && goalIdentity?.id === expected.id && goalIdentity.revision === expected.revision
);

/** Bind an edit to the stored goal without exposing its private identity. */
export const smartTaskEditRevision = (entry: StoredObjectiveEntry): string => (
  createHash('sha256').update(JSON.stringify(entry.goalIdentity ?? entry)).digest('hex')
);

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
  const { runRevision } = raw;
  if (runRevision !== undefined && !isGoalRunRevision(runRevision, revision)) return undefined;
  const extras = readGoalImportCredit(raw, startsAtMs, deadlineAtMs);
  if (!extras) return undefined;
  return {
    version, id, revision, ...(runRevision === undefined ? {} : { runRevision }), startsAtMs,
    ...extras,
  };
}

const isGoalRunRevision = (value: unknown, revision: number): value is number => (
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= revision
);

function readGoalImportCredit(
  raw: Record<string, unknown>, startsAtMs: number, deadlineAtMs: number,
): Pick<GoalIdentity, 'legacyEnergyCredit'> | undefined {
  if (raw.legacyEnergyCredit === undefined) return {};
  const legacyEnergyCredit = readLegacyEnergyCredit(raw.legacyEnergyCredit, startsAtMs, deadlineAtMs);
  return legacyEnergyCredit === undefined ? undefined : { legacyEnergyCredit };
}

function readLegacyEnergyCredit(
  raw: unknown, cutoverMs: number, deadlineAtMs: number,
): LegacyEnergyCredit | undefined {
  if (!isUnknownRecord(raw)) return undefined;
  if (raw.kind === 'start_fresh') return { kind: raw.kind };
  if (raw.kind === 'verified' && isGoalStart(raw.startedAtMs, deadlineAtMs) && raw.startedAtMs <= cutoverMs) {
    return { kind: raw.kind, startedAtMs: raw.startedAtMs };
  }
  return undefined;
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
  if (unchanged) return goalIdentity;
  const revision = goalIdentity.revision + 1;
  return resolveObjectiveTargetValue(entry) === resolveObjectiveTargetValue(previous)
    ? { ...goalIdentity, revision } : { ...goalIdentity, revision, runRevision: revision };
}
