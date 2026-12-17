import type { MeteredPricePeriod } from '../../../packages/planner-types/src/priceHorizon';
import type { MeteredRunCommitment, PersistedMeteredDeliveryState } from './planHistoryMeteredState';
import type { InProgressCommitment, InProgressRecord } from './planHistoryInProgressState';
import { appendHourlyContribution } from './planHistoryV4Helpers';
import { mergeHourStartBookings } from './planHistoryHourStartBookings';
import { persistTaskNonDelivery, restoreTaskNonDelivery } from './taskDeliveryState';
import { restoreEnergyTaskIdle } from './deliveryEvidence';
import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectivePlanHistoryRecord } from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { getLogger } from '../../logging/logger';

const logger = getLogger('deferred_objectives');
const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * An in-progress run across a restart: the row the recorder (`planHistory.ts`)
 * saves for it, and how a saved row merges back into the live run, on the run's
 * first tick after a restart or when a failed boot read recovers. Saving and
 * resuming the commitment live together here so the two stay mirrors.
 */

// The commitment as saved. A run still learning, undelivered, with a trusted
// start is saved as learning and carries that start as its anchor; a resumed
// run keeps the anchor it was restored with, so a second restart resumes it the
// same way.
//
// Otherwise a learning run is saved as unknown. With delivery, that is what
// `backfillCommitment` decides on the next plannable tick anyway, and it keeps
// the row readable by an older build, whose validator rejects `learning` and
// deletes the row with its delivery. With no trusted start, nothing could show
// after the restart that the run stood still while PELS was down, and a start
// adopted after the restart would measure only from the restart.
const toPersistedCommitment = (record: InProgressRecord): MeteredRunCommitment => {
  const { commitment } = record;
  if (commitment.kind === 'known' || commitment.kind === 'unknown') return commitment;
  const startProgressValue = commitment.kind === 'resumed_learning'
    ? commitment.startProgressValue
    : record.startProgressValue;
  if (record.deliveredKWh > 0 || startProgressValue === null) return { kind: 'unknown' };
  return { kind: 'learning', startProgressValue };
};

// The commitment a restored run resumes with. Known and unknown stay as saved;
// a run saved while learning keeps learning under the restart gate, anchored at
// the start progress it had before the restart.
const resumeSavedCommitment = (state: PersistedMeteredDeliveryState): InProgressCommitment => (
  state.commitment.kind === 'learning'
    ? { kind: 'resumed_learning', startProgressValue: state.commitment.startProgressValue }
    : state.commitment
);

export const toPersistedMeteredDeliveryState = (record: InProgressRecord): PersistedMeteredDeliveryState => ({
  version: 1,
  deviceId: record.deviceId,
  deadlineAtMs: record.deadlineAtMs,
  ...(record.preparation === undefined ? {} : { preparation: record.preparation }),
  ...(record.preparation && record.metAtMs === null ? {
    preparationProgress: {
      targetValue: record.targetValue,
      finalProgressValue: record.finalProgressValue,
      finalProgressDirection: record.finalProgressDirection,
    },
  } : {}),
  startedAtMs: record.startedAtMs,
  deliveryEvidence: {
    ...record.deliveryEvidence, nonDelivery: persistTaskNonDelivery(record.deliveryEvidence.nonDelivery),
  },
  commitment: toPersistedCommitment(record),
  startProgressValue: record.startProgressValue,
  ...(record.metAtMs === null ? {} : {
    completion: {
      objectiveKind: record.objectiveKind,
      targetValue: record.targetValue,
      metAtMs: record.metAtMs,
      metReason: record.metReason,
      finalProgressValue: record.finalProgressValue,
      finalProgressDirection: record.finalProgressDirection,
    },
  }),
  deliveredKWh: record.deliveredKWh,
  totalCost: record.totalCost,
  costDisplay: record.costDisplay,
  deliveryPriceComplete: record.deliveryPriceComplete,
  hourlyContributions: record.hourlyContributions.slice(),
  hourStartBookings: record.hourStartBookings.slice(),
});

const restoreCompletion = (
  record: InProgressRecord,
  state: PersistedMeteredDeliveryState,
  evaluation: TaskEvaluation | null,
): Partial<Pick<InProgressRecord,
  'satisfied' | 'metAtMs' | 'metReason' | 'finalProgressValue' | 'finalProgressDirection'
>> => {
  const saved = state.completion;
  if (saved === undefined || record.trustedUnmetSinceStart
    || saved.targetValue !== record.targetValue || saved.objectiveKind !== record.objectiveKind) return {};
  // An ongoing accepted plateau retains the previously accepted reading, just
  // as it does on an ordinary (non-restart) observation.
  if (evaluation?.completion.kind === 'accepted_near_target' || record.metReason === 'stalled') {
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
};

const restoreDeliveryEvidence = (state: PersistedMeteredDeliveryState): InProgressRecord['deliveryEvidence'] => {
  const energyIdle = restoreEnergyTaskIdle(state.deliveryEvidence.energyIdle);
  return {
    explanation: state.deliveryEvidence.explanation,
    nonDelivery: restoreTaskNonDelivery(state.deliveryEvidence.nonDelivery),
    ...(energyIdle === undefined ? {} : { energyIdle }),
  };
};

// An explicit task change can end a restored run before its first diagnostic.
// A completed run or saved preparation progress identifies the obligation.
export const restoreRecordedRun = (state: PersistedMeteredDeliveryState): InProgressRecord | null => {
  const completion = state.completion;
  const progress = completion ?? state.preparationProgress;
  if (!progress) return null;
  return {
    deviceId: state.deviceId,
    deviceName: null,
    objectiveKind: completion?.objectiveKind ?? 'temperature',
    targetValue: progress.targetValue,
    deadlineAtMs: state.deadlineAtMs,
    ...(state.preparation === undefined ? {} : { preparation: state.preparation }),
    startedAtMs: state.startedAtMs,
    startProgressValue: state.startProgressValue,
    finalProgressValue: progress.finalProgressValue,
    finalProgressDirection: progress.finalProgressDirection,
    satisfied: completion !== undefined,
    trustedUnmetSinceStart: false,
    metAtMs: completion?.metAtMs ?? null,
    metReason: completion?.metReason ?? null,
    initialEnergyNeededKWh: state.commitment.kind === 'known' ? state.commitment.kwh : 0,
    commitment: resumeSavedCommitment(state),
    usedDeadlineReserve: false,
    observedIntervals: completion ? [{ fromMs: completion.metAtMs, toMs: completion.metAtMs }] : [],
    originalPlan: null,
    finalPlan: null,
    revisionCount: 0,
    revisions: [],
    progressSamples: new Map(),
    deliveryEvidence: restoreDeliveryEvidence(state),
    deliveredKWh: state.deliveredKWh,
    totalCost: state.totalCost,
    costDisplay: state.costDisplay,
    hasDeliveryContribution: true,
    deliveryPriceComplete: state.deliveryPriceComplete,
    hourlyContributions: state.hourlyContributions.slice(),
    hourStartBookings: state.hourStartBookings.slice(),
  };
};

// A device runs one user task at a time, so a saved user run that began
// before another recorded run of the same device began cannot still be open:
// the later run superseded it. Merging it would date the live run back to the
// stale start and add the stale delivery. Backfilled entries carry no observed
// start, so they supersede nothing.
export const isSupersededSavedRun = (
  state: PersistedMeteredDeliveryState,
  entries: readonly DeferredObjectivePlanHistoryRecord[],
): boolean => {
  const superseding = state.preparation === undefined
    ? entries.find((entry) => entry.deviceId === state.deviceId && entry.preparation === undefined
      && entry.discoveredFrom !== 'backfill' && entry.startedAtMs > state.startedAtMs)
    : undefined;
  if (superseding === undefined) return false;
  logger.warn({
    event: 'deferred_objective_saved_run_discarded',
    deviceId: state.deviceId,
    deadlineAtMs: state.deadlineAtMs,
    savedStartedAtMs: state.startedAtMs,
    savedDeliveredKWh: state.deliveredKWh,
    supersedingStartedAtMs: superseding.startedAtMs,
  });
  return true;
};

// Merges a saved run into the live record for the same task. The saved values
// win where both sides hold one: the run's start, its start reading, its
// commitment, its hour-start bookings. Delivery and cost add up; the downtime
// between the two is never billed.
export const mergeSavedRun = (
  record: InProgressRecord,
  state: PersistedMeteredDeliveryState,
  evaluation: TaskEvaluation | null,
): InProgressRecord => {
  logger.info({
    event: 'deferred_objective_saved_run_merged',
    deviceId: record.deviceId,
    deadlineAtMs: record.deadlineAtMs,
    liveStartedAtMs: record.startedAtMs,
    savedStartedAtMs: state.startedAtMs,
    liveDeliveredKWh: record.deliveredKWh,
    savedDeliveredKWh: state.deliveredKWh,
  });
  let hourlyContributions = state.hourlyContributions.slice();
  for (const contribution of record.hourlyContributions) {
    hourlyContributions = appendHourlyContribution(hourlyContributions, contribution);
  }
  return {
    ...record,
    ...restoreCompletion(record, state, evaluation),
    startedAtMs: Math.min(record.startedAtMs, state.startedAtMs),
    // The run began where it stood before the restart, not at the first
    // reading after it. A run saved before any trusted reading keeps the
    // live record's own first trusted reading.
    startProgressValue: state.startProgressValue ?? record.startProgressValue,
    deliveryEvidence: restoreDeliveryEvidence(state),
    commitment: resumeSavedCommitment(state),
    deliveredKWh: state.deliveredKWh + record.deliveredKWh,
    totalCost: state.totalCost + record.totalCost,
    costDisplay: state.costDisplay ?? record.costDisplay,
    hasDeliveryContribution: true,
    deliveryPriceComplete: state.deliveryPriceComplete && record.deliveryPriceComplete,
    hourlyContributions,
    hourStartBookings: mergeHourStartBookings(state.hourStartBookings, record.hourStartBookings),
  };
};

export function integrateMeteredDelivery(
  record: InProgressRecord,
  startMs: number,
  endMs: number,
  currentDrawKw: number,
  prices: readonly MeteredPricePeriod[],
): InProgressRecord {
  let cursorMs = startMs;
  const deliveredKWh = record.deliveredKWh + currentDrawKw * ((endMs - startMs) / ONE_HOUR_MS);
  let totalCost = record.totalCost;
  let costDisplay = record.costDisplay;
  let hourlyContributions = record.hourlyContributions;
  let deliveryPriceComplete = record.deliveryPriceComplete;
  for (const price of prices) {
    const sliceStartMs = Math.max(startMs, cursorMs, price.startMs);
    const sliceEndMs = Math.min(endMs, price.endMs);
    if (sliceEndMs <= sliceStartMs) continue;
    if (sliceStartMs > cursorMs && currentDrawKw > 0) deliveryPriceComplete = false;
    const sliceDeliveredKWh = currentDrawKw * ((sliceEndMs - sliceStartMs) / ONE_HOUR_MS);
    totalCost += sliceDeliveredKWh * price.priceValue;
    costDisplay ??= price.costDisplay;
    hourlyContributions = appendHourlyContribution(hourlyContributions, {
      atMs: price.startMs,
      endsAtMs: price.endMs,
      deliveredKWh: sliceDeliveredKWh,
      priceValue: price.priceValue,
      tone: price.tone,
    });
    cursorMs = sliceEndMs;
  }
  if (cursorMs < endMs && currentDrawKw > 0) deliveryPriceComplete = false;
  return {
    ...record,
    hasDeliveryContribution: true,
    deliveredKWh,
    totalCost,
    costDisplay,
    hourlyContributions,
    deliveryPriceComplete,
  };
}
