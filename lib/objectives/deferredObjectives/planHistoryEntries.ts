import type { DeferredObjectivePlanHistoryHourlyContribution, DeferredObjectivePlanHistoryRecord,
  ResolvedDeferredObjectivePlanHistoryEntry } from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import type {
  DeferredObjectiveActivePlanTrajectory,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { historyKey, type GoalRun, type RunScope } from './goalRun';
import { mergeHourStartBookings } from './planHistoryHourStartBookings';
import { drainProgressSamples } from './planHistoryProgressSamples';
import {
  resolveDeferredPlanHistoryMissAttribution,
} from '../../../packages/shared-domain/src/deferredPlanHistoryAttribution';
import { samePreparationOrigin } from './activePlanSignature';
import type { InProgressRecord } from './planHistoryInProgressState';

export const readUserTaskTrajectory = (
  entries: Iterable<InProgressRecord | { version: 1 }>, deviceId: string, run?: GoalRun,
): DeferredObjectiveActivePlanTrajectory | null => {
  for (const record of entries) {
    if ('version' in record || record.deviceId !== deviceId || record.preparation !== undefined) continue;
    if (record.run?.goalId !== run?.goalId || record.run?.historyRunId !== run?.historyRunId) continue;
    return {
      startProgressValue: record.startProgressValue,
      progressSamples: drainProgressSamples(record.progressSamples),
    };
  }
  return null;
};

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

type Entry = DeferredObjectivePlanHistoryRecord & RunScope;

export function sameHistoryRun(a: Entry, b: Entry): boolean {
  if (a.run || b.run) return historyKey(a) === historyKey(b);
  return a.deviceId === b.deviceId && a.deadlineAtMs === b.deadlineAtMs
    && a.targetValue === b.targetValue && samePreparationOrigin(a.preparation, b.preparation)
    && (!a.objectiveKind || !b.objectiveKind || a.objectiveKind === b.objectiveKind);
}

// A grace-period finalization closes an observation segment. A later sighting
// before the deadline can still belong to that same stamped goal run.
export function precedesResumption(
  held: Entry, resumed: Pick<Entry, 'deviceId' | 'deadlineAtMs' | 'startedAtMs' | 'run'>,
): boolean {
  return held.run !== undefined && resumed.run !== undefined && historyKey(held) === historyKey(resumed)
    && held.discoveredFrom === 'observation' && held.startedAtMs < resumed.startedAtMs
    && held.finalizedAtMs <= resumed.startedAtMs && resumed.startedAtMs < resumed.deadlineAtMs;
}

function combinedCost(current: Entry, cost: number | undefined) {
  if (cost === undefined || (current.deliveredKWh !== undefined && current.totalCost === undefined)) return undefined;
  return (current.totalCost ?? 0) + cost;
}

function missingMetering(current: Entry, other: Entry, checkpoint: boolean) {
  const held = current.hourlyContributions ?? [];
  const periods = (other.hourlyContributions ?? []).filter((period) => checkpoint || !held.some(
    (part) => part.atMs < period.endsAtMs && part.endsAtMs > period.atMs,
  ));
  const complete = checkpoint || current.deliveredKWh === undefined
    || (periods.length > 0 && periods.length === other.hourlyContributions?.length);
  if (!complete && !periods.length) return undefined;
  const energy = complete ? other.deliveredKWh : periods.reduce((sum, p) => sum + p.deliveredKWh, 0);
  if (energy === undefined) return undefined;
  const cost = complete ? other.totalCost : periods.reduce((sum, p) => sum + p.deliveredKWh * p.priceValue, 0);
  return { energy, cost, periods };
}

// A checkpoint predates this process. Its metering and local observations are
// disjoint even if both contribute to the same price period. Two finalized
// records can overlap, so only add periods absent from the durable record.
export function mergeHistoryDelivery(current: Entry, other: Entry, checkpoint = false): Entry {
  const additional = missingMetering(current, other, checkpoint);
  if (!additional) return current;
  const { energy, cost, periods } = additional;
  let hourlyContributions = current.hourlyContributions ?? [];
  for (const period of periods) hourlyContributions = appendHourlyContribution(hourlyContributions, period);
  const hourStartBookings = mergeHourStartBookings(other.hourStartBookings ?? [], current.hourStartBookings ?? []);
  const initial = checkpoint ? other.startProgressValue : null;
  return {
    ...current,
    startedAtMs: Math.min(current.startedAtMs, other.startedAtMs),
    startProgressValue: initial ?? current.startProgressValue,
    deliveredKWh: (current.deliveredKWh ?? 0) + energy,
    totalCost: combinedCost(current, cost),
    costDisplay: current.costDisplay ?? other.costDisplay,
    ...(hourlyContributions.length ? { hourlyContributions } : {}),
    ...(hourStartBookings.length ? { hourStartBookings } : {}),
  };
}

// The two observations are disjoint, even if they metered the same price period.
// Preserve the original start and the resumed segment's final status and reading.
export function joinResumedHistory(earlier: Entry, resumed: Entry): Entry {
  return {
    ...mergeHistoryDelivery(resumed, earlier, true),
    startedAtMs: earlier.startedAtMs,
    startProgressValue: earlier.startProgressValue ?? resumed.startProgressValue,
    initialEnergyNeededKWh: earlier.initialEnergyNeededKWh ?? resumed.initialEnergyNeededKWh,
    initialEnergyExpectedKWh: earlier.initialEnergyExpectedKWh ?? resumed.initialEnergyExpectedKWh,
    originalPlan: earlier.originalPlan ?? resumed.originalPlan,
    usedDeadlineReserve: earlier.usedDeadlineReserve || resumed.usedDeadlineReserve,
    observedIntervals: earlier.observedIntervals.concat(resumed.observedIntervals),
    progressSamples: (earlier.progressSamples ?? []).concat(resumed.progressSamples ?? []),
  };
}

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export const mergeRecoveredEntries = (
  durable: readonly Entry[], local: readonly Entry[],
): Entry[] => {
  const merged = durable.slice();
  for (const entry of local) {
    const index = merged.findIndex((candidate) => candidate.id === entry.id || sameHistoryRun(candidate, entry));
    const existing = merged[index];
    if (!existing) merged.push(entry);
    else if (existing.discoveredFrom === 'backfill') merged[index] = entry;
    else if (entry.discoveredFrom === 'observation') {
      merged[index] = precedesResumption(existing, entry)
        ? joinResumedHistory(existing, entry) : mergeHistoryDelivery(existing, entry);
    }
  }
  return merged;
};
/* eslint-enable functional/immutable-data */

// Aggregate measured delivery within the same source price interval. A source
// correction keeps the energy-weighted paid price, so the strip and total cost
// describe the same measurements rather than repricing earlier consumption.
export const appendHourlyContribution = (
  list: readonly DeferredObjectivePlanHistoryHourlyContribution[],
  next: DeferredObjectivePlanHistoryHourlyContribution,
): DeferredObjectivePlanHistoryHourlyContribution[] => {
  const existingIndex = list.findIndex((entry) => entry.atMs === next.atMs && entry.endsAtMs === next.endsAtMs);
  const existing = existingIndex === -1 ? undefined : list[existingIndex];
  if (existing === undefined) {
    return [...list, next];
  }
  const merged: DeferredObjectivePlanHistoryHourlyContribution = {
    atMs: next.atMs,
    endsAtMs: next.endsAtMs,
    deliveredKWh: existing.deliveredKWh + next.deliveredKWh,
    priceValue: existing.deliveredKWh + next.deliveredKWh > 0
      ? (existing.deliveredKWh * existing.priceValue + next.deliveredKWh * next.priceValue)
        / (existing.deliveredKWh + next.deliveredKWh)
      : next.priceValue,
    tone: next.tone,
  };
  return list.map((entry, index) => (index === existingIndex ? merged : entry));
};

// The archived entry drives both the displayed attribution and this event.
export const buildFinalizedAttributionEvent = (
  entry: ResolvedDeferredObjectivePlanHistoryEntry,
): Record<string, unknown> => {
  const attribution = resolveDeferredPlanHistoryMissAttribution(entry);
  return {
    event: 'deferred_objective_history_finalized',
    deviceId: entry.deviceId,
    objectiveKind: entry.objectiveKind,
    outcome: entry.outcome,
    missCause: attribution.cause,
    plannedKWh: attribution.plannedKWh,
    deliveredKWh: attribution.deliveredKWh,
    planningSpeedKw: attribution.planningSpeedKw,
    rateConfidence: attribution.rateConfidence,
    acceptedSamples: attribution.acceptedSamples,
    dailyBudgetExhaustedBucketCount: attribution.dailyBudgetExhaustedBucketCount,
    contributingCauses: attribution.contributors,
  };
};
