import type { DeferredObjectiveActivePlanRecorder } from './activePlanRecorder';
import type { ActivePlanFlowCardSeed } from './activePlanRevisionBuild';
import type { DeferredObjectivePlanHistoryRecorder } from './planHistory';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { TaskEvaluation } from './taskEvaluation';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { goalRunFor } from './goalRun';
import { samePreparationOrigin } from './activePlanSignature';

export type DeferredObjectiveChangeInput = {
  deviceId: string;
  deviceName: string | null;
  prevEntry: DeferredObjectiveSettingsEntry | undefined;
  nextEntry: DeferredObjectiveSettingsEntry | undefined;
  nowMs: number;
  previousEvaluation?: TaskEvaluation;
};

const isActive = (entry: DeferredObjectiveSettingsEntry | undefined): entry is DeferredObjectiveSettingsEntry => (
  entry !== undefined && entry.enabled
);

const objectivesMatch = (
  a: DeferredObjectiveSettingsEntry,
  b: DeferredObjectiveSettingsEntry,
): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.deadlineAtMs !== b.deadlineAtMs) return false;
  if (!samePreparationOrigin(a.preparation, b.preparation)) return false;
  if (a.enforcement !== b.enforcement) return false;
  if (resolveObjectiveTargetValue(a) !== resolveObjectiveTargetValue(b)) return false;
  if (a.kind === 'ev_soc' && b.kind === 'ev_soc') {
    return (a.departureMode ?? 'ordinary') === (b.departureMode ?? 'ordinary');
  }
  return true;
};

const seedFromEntry = (
  deviceId: string,
  deviceName: string | null,
  entry: DeferredObjectiveSettingsEntry,
): ActivePlanFlowCardSeed => ({
  deviceId,
  deviceName,
  objectiveKind: entry.kind,
  targetValue: resolveObjectiveTargetValue(entry),
  historyRunId: goalRunFor(entry)?.historyRunId,
  deadlineAtMs: entry.deadlineAtMs,
  enforcement: entry.enforcement,
  ...(entry.rescue ? { rescue: entry.rescue } : {}),
  ...(entry.kind === 'ev_soc' && entry.departureMode ? { departureMode: entry.departureMode } : {}),
  ...(entry.preparation ? { preparation: entry.preparation } : {}),
});

/**
 * Apply a user-initiated change to a device's deferred objective. Notifies both recorders so
 * the active-plan hero and the plan-history audit trail stay consistent with intent:
 *
 * - Replace (different deadline OR same deadline + different target/enforcement): finalize the
 *   prior history run as `met` if still satisfied, otherwise `'replaced'` (only before the deadline —
 *   see the deadline-passed gate below), seed a fresh pending active plan.
 * - Clear: retain success only if still satisfied, otherwise record `'abandoned'` (same gate); drop the active plan.
 * - New: just seed the active plan; nothing to finalize.
 *
 * Same-deadline target changes are deliberately treated as two separate runs: the prior
 * committed plan is finalized for history, and the active record is replaced in-place with a
 * pending plan for the replacement objective.
 *
 * Caller responsibility: pass the entries actually persisted in settings before/after the
 * write, so this helper does not need to read settings itself. The deadline
 * observer may already have finalized an elapsed run. Finalization there and
 * here is idempotent.
 *
 * Deadline-passed gate: when the prior entry's deadline has already elapsed at `nowMs`, the
 * user-change path swaps `finalizeForUserChange` for `finalizeElapsedDeadline`, which pushes
 * a `'deadline_passed'` history entry synchronously (resolving to `'met'` / `'missed'` based
 * on observed progress) instead of the muted `'replaced'` / `'abandoned'` shape. The
 * synchronous path matters in `power_source = flow` mode where the next plan cycle can be
 * arbitrarily delayed — a restart in that window would otherwise drop the just-completed
 * run from history entirely. Without this gate, a user creating the next task at the old
 * deadline (e.g. a "When deadline reached" Flow rolling into "Set deadline") would
 * misclassify a run that actually reached its deadline.
 */
export const applyDeferredObjectiveChange = (
  change: DeferredObjectiveChangeInput,
  planHistoryRecorder: DeferredObjectivePlanHistoryRecorder,
  activePlanRecorder: DeferredObjectiveActivePlanRecorder,
): void => {
  const {
    deviceId,
    deviceName,
    prevEntry,
    nextEntry,
    nowMs,
    previousEvaluation,
  } = change;

  const prevActive = isActive(prevEntry);
  const nextActive = isActive(nextEntry);
  if (prevActive && nextActive && objectivesMatch(prevEntry, nextEntry)) return;

  // History can publish during finalization. Apply the plan change first so a
  // subscriber that writes a newer goal can leave its pending plan in place.
  if (nextActive) activePlanRecorder.markPending(seedFromEntry(deviceId, deviceName, nextEntry), nowMs);
  else if (prevActive) activePlanRecorder.clearForDevice(deviceId);

  if (!prevActive) return;
  const previousRun = goalRunFor(prevEntry);
  if (nextActive && previousRun && previousRun.historyRunId === goalRunFor(nextEntry)?.historyRunId) return;
  if (prevEntry.deadlineAtMs <= nowMs) {
    planHistoryRecorder.finalizeElapsedDeadline(deviceId, nowMs, prevEntry);
  } else {
    planHistoryRecorder.finalizeForUserChange(
      deviceId, nowMs, nextActive ? 'replaced' : 'abandoned', previousEvaluation, prevEntry,
    );
  }
};
