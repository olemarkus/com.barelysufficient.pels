import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type { DeferredObjectivePreparationOrigin } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { StoredObjectiveEntry } from './goalIdentity';

/** A goal owns cumulative progress. A target edit begins a new report run within that goal. */
export type GoalRun = Readonly<{
  goalId: string;
  historyRunId: string;
  objectiveKind: StoredObjectiveEntry['kind'];
  targetValue: number;
}>;

export type RunScope = { run?: GoalRun };

export const preparationGoalId = (origin: DeferredObjectivePreparationOrigin): string => (
  JSON.stringify([origin.scheduleId, origin.occurrenceKey, origin.atMs, origin.mode])
);

export const goalRunFor = (entry: StoredObjectiveEntry): GoalRun | undefined => {
  const { preparation, goalIdentity, kind: objectiveKind } = entry;
  const goalId = goalIdentity?.id ?? (preparation && preparationGoalId(preparation));
  if (!goalId) return undefined;
  const targetValue = resolveObjectiveTargetValue(entry);
  const historyRunId = JSON.stringify([goalId, goalIdentity?.runRevision ?? 1, objectiveKind, targetValue]);
  return { goalId, historyRunId, objectiveKind, targetValue };
};

export function isGoalRun(raw: unknown): raw is GoalRun {
  return isUnknownRecord(raw)
    && typeof raw.goalId === 'string' && raw.goalId.trim().length > 0
    && typeof raw.historyRunId === 'string' && raw.historyRunId.trim().length > 0
    && (raw.objectiveKind === 'temperature' || raw.objectiveKind === 'energy' || raw.objectiveKind === 'ev_soc')
    && isFiniteNumber(raw.targetValue);
}

export function matchesEndingGoal(
  record: RunScope & { deviceId: string; deadlineAtMs: number }, goal: StoredObjectiveEntry | undefined,
): boolean {
  if (!goal || !record.run) return true;
  return historyKey(record) === historyKey({
    deviceId: record.deviceId, deadlineAtMs: goal.deadlineAtMs, run: goalRunFor(goal),
  });
}

export function historyKey({ deviceId, deadlineAtMs, run }: RunScope & {
  deviceId: string; deadlineAtMs: number;
}): string {
  return run ? JSON.stringify([deviceId, deadlineAtMs, run.goalId, run.historyRunId]) : `${deviceId}|${deadlineAtMs}`;
}
