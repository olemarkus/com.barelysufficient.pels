import type { DeferredObjectivePlanHistoryRecord } from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { samePreparationOrigin } from './activePlanSignature';

// Preparation can run every day across several devices. Keep its support
// history bounded separately so it cannot evict the user's Smart task history.
const HISTORY_ENTRY_CAP = 30;

export const capPlanHistoryEntries = (
  entries: readonly DeferredObjectivePlanHistoryRecord[],
): DeferredObjectivePlanHistoryRecord[] => {
  const oldestFirst = [...entries].sort((a, b) => a.finalizedAtMs - b.finalizedAtMs);
  const user = oldestFirst.filter((entry) => entry.preparation === undefined).slice(-HISTORY_ENTRY_CAP);
  const preparation = oldestFirst.filter((entry) => entry.preparation !== undefined).slice(-HISTORY_ENTRY_CAP);
  return [...user, ...preparation].sort((a, b) => a.finalizedAtMs - b.finalizedAtMs);
};

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export const mergeRecoveredEntries = (
  durable: readonly DeferredObjectivePlanHistoryRecord[],
  local: readonly DeferredObjectivePlanHistoryRecord[],
): DeferredObjectivePlanHistoryRecord[] => {
  const merged = durable.slice();
  const durableIds = new Set(durable.map((entry) => entry.id));
  for (const entry of local) {
    if (durableIds.has(entry.id)) continue;
    const existingIndex = merged.findIndex((candidate) => candidate.deviceId === entry.deviceId
      && candidate.deadlineAtMs === entry.deadlineAtMs
      && samePreparationOrigin(candidate.preparation, entry.preparation));
    const existing = existingIndex < 0 ? undefined : merged[existingIndex];
    if (existing === undefined) {
      merged.push(entry);
      continue;
    }
    if (existing.discoveredFrom === 'backfill' && entry.discoveredFrom === 'observation') {
      merged[existingIndex] = entry;
      continue;
    }
    if (entry.discoveredFrom === 'observation') merged.push(entry);
  }
  return merged;
};
/* eslint-enable functional/immutable-data */
