import { randomUUID } from 'node:crypto';
import { historyKey } from './goalRun';
import { samePreparationOrigin } from './activePlanSignature';
import { appendHourlyContribution, precedesResumption } from './planHistoryEntries';
import { restoreTaskCompletion } from './taskCompletion';
import { MAX_REVISIONS_PER_ENTRY, pickRicherSnapshot } from './planHistoryRevisions';
import {
  progressSampleBucketMs, rebucketProgressSamples, PROGRESS_SAMPLES_PER_ENTRY_CAP,
} from './planHistoryProgressSamples';
import type { MeteredPricePeriod } from '../../../packages/planner-types/src/priceHorizon';
import type { MeteredRunCommitment, PersistedMeteredDeliveryState } from './planHistoryMeteredState';
import { archiveObservedHistoryBeforeUpgrade, type InProgressCommitment, type InProgressRecord }
  from './planHistoryInProgressState';
import { mergeHourStartBookings } from './planHistoryHourStartBookings';
import { restoreDeliveryEvidence } from './taskDeliveryTracker';
import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectivePlanHistoryRecord } from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { getLogger } from '../../logging/logger';
import { deliveredEnergyKWh, type DeviceDeliveryInterval } from './deviceDelivery';

const logger = getLogger('deferred_objectives');

// Learning can resume when the run has no metered delivery and a trusted
// starting reading. Compare that same reading after every restart.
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
  capture: {
    objectiveKind: record.objectiveKind,
    targetValue: record.targetValue,
    finalProgressValue: record.finalProgressValue,
    finalProgressDirection: record.finalProgressDirection,
    usedDeadlineReserve: record.usedDeadlineReserve,
    observedIntervals: record.observedIntervals,
    originalPlan: record.originalPlan,
    finalPlan: record.finalPlan,
    revisionCount: record.revisionCount,
    revisions: record.revisions,
    progressSamples: [...record.progressSamples],
    hasDeliveryContribution: record.hasDeliveryContribution,
  },
  deviceId: record.deviceId,
  ...(record.run && { run: record.run }),
  deadlineAtMs: record.deadlineAtMs,
  ...(record.preparation === undefined ? {} : { preparation: record.preparation }),
  startedAtMs: record.startedAtMs,
  deliveryEvidence: record.deliveryEvidence,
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
  ...(record.deviceStopped ? { deviceStopped: true } : {}),
  deliveredKWh: record.deliveredKWh,
  totalCost: record.totalCost,
  costDisplay: record.costDisplay,
  deliveryPriceComplete: record.deliveryPriceComplete,
  hourlyContributions: record.hourlyContributions.slice(),
  hourStartBookings: record.hourStartBookings.slice(),
});

type EndingGoal = Pick<InProgressRecord, 'objectiveKind' | 'targetValue'>;

const UNOBSERVED_RESTORED_PROGRESS = {
  finalProgressValue: null,
  finalProgressDirection: 'unknown',
  satisfied: false,
  trustedUnmetSinceStart: false,
  metAtMs: null,
  metReason: null,
} as const;

function readRestoredProgress(state: PersistedMeteredDeliveryState, endingGoal: EndingGoal | undefined) {
  if (state.completion) return { ...state.completion, satisfied: true, trustedUnmetSinceStart: false };
  if (state.preparationProgress) {
    return { ...UNOBSERVED_RESTORED_PROGRESS, ...state.preparationProgress, objectiveKind: 'temperature' as const };
  }
  if (state.capture) {
    const { objectiveKind, targetValue, finalProgressValue, finalProgressDirection } = state.capture;
    return { ...UNOBSERVED_RESTORED_PROGRESS, objectiveKind, targetValue, finalProgressValue, finalProgressDirection };
  }
  const goal = state.run ?? endingGoal;
  return goal ? {
    ...UNOBSERVED_RESTORED_PROGRESS, objectiveKind: goal.objectiveKind, targetValue: goal.targetValue,
  } : null;
}

// A saved result or an independently verified ending goal identifies the run.
export const restoreRecordedRun = (
  state: PersistedMeteredDeliveryState, endingGoal?: EndingGoal,
): InProgressRecord | null => {
  const progress = readRestoredProgress(state, endingGoal);
  if (!progress) return null;
  const { metAtMs } = progress;
  const {
    usedDeadlineReserve = false,
    observedIntervals = metAtMs === null ? [] : [{ fromMs: metAtMs, toMs: metAtMs }],
    originalPlan = null, finalPlan = null, revisionCount = 0, revisions = [],
    progressSamples, hasDeliveryContribution = true,
  } = state.capture ?? {};
  return {
    ...progress,
    deviceStopped: state.deviceStopped === true,
    deviceId: state.deviceId,
    ...(state.run && { run: state.run }),
    deviceName: null,
    deadlineAtMs: state.deadlineAtMs,
    ...(state.preparation === undefined ? {} : { preparation: state.preparation }),
    startedAtMs: state.startedAtMs,
    startProgressValue: state.startProgressValue,
    commitment: resumeSavedCommitment(state),
    usedDeadlineReserve,
    observedIntervals,
    originalPlan,
    finalPlan,
    revisionCount,
    revisions,
    progressSamples: new Map(progressSamples),
    deliveryEvidence: restoreDeliveryEvidence(state.deliveryEvidence),
    deliveredKWh: state.deliveredKWh,
    totalCost: state.totalCost,
    costDisplay: state.costDisplay,
    hasDeliveryContribution,
    deliveryPriceComplete: state.deliveryPriceComplete,
    hourlyContributions: state.hourlyContributions.slice(),
    hourStartBookings: state.hourStartBookings.slice(),
  };
};

/** Keep the checkpoint separate: a settings import proves no history-run identity. */
export function archiveMeteredDeliveryBeforeUpgrade(
  saved: PersistedMeteredDeliveryState, cutoverMs: number,
): DeferredObjectivePlanHistoryRecord | undefined {
  if (saved.startedAtMs >= cutoverMs || (saved.completion?.metAtMs ?? 0) > cutoverMs
    || saved.capture?.observedIntervals.some(({ toMs }) => toMs > cutoverMs)) return undefined;
  const observed = restoreRecordedRun(saved);
  if (observed) return archiveObservedHistoryBeforeUpgrade(observed, cutoverMs);

  // The earlier format can carry metered activity without the task's kind or target.
  return {
    id: randomUUID(),
    deliveryExplanation: saved.deliveryEvidence.explanation,
    deviceId: saved.deviceId,
    targetValue: null,
    deadlineAtMs: saved.deadlineAtMs,
    startedAtMs: saved.startedAtMs,
    finalizedAtMs: cutoverMs,
    startProgressValue: null,
    finalProgressValue: null,
    outcome: 'recorded_before_upgrade',
    metAtMs: null,
    usedDeadlineReserve: false,
    observedIntervals: [],
    discoveredFrom: 'observation',
    originalPlan: null,
    finalPlan: null,
    deliveredKWh: saved.deliveredKWh,
    ...(saved.deliveryPriceComplete ? { totalCost: saved.totalCost } : {}),
    ...(saved.costDisplay === null ? {} : { costDisplay: saved.costDisplay }),
    ...(saved.hourlyContributions.length === 0 ? {} : { hourlyContributions: saved.hourlyContributions }),
    ...(saved.hourStartBookings.length === 0 ? {} : { hourStartBookings: saved.hourStartBookings }),
  };
}

// A device runs one user task at a time, so a saved user run that began
// before another recorded run of the same device began cannot still be open:
// the later run superseded it. Merging it would date the live run back to the
// stale start and add the stale delivery. Backfilled entries carry no observed
// start, so they supersede nothing.
export const isSupersededSavedRun = (
  state: PersistedMeteredDeliveryState,
  entries: readonly DeferredObjectivePlanHistoryRecord[],
): boolean => {
  if (state.run) return entries.some((entry) => entry.discoveredFrom === 'observation'
    && historyKey(entry) === historyKey(state) && !precedesResumption(entry, state));
  if (state.preparation) {
    return entries.some((entry) => entry.discoveredFrom === 'observation' && entry.deviceId === state.deviceId
      && entry.startedAtMs === state.startedAtMs && samePreparationOrigin(entry.preparation, state.preparation));
  }
  // A checkpoint delete can fail after its unstamped history was saved.
  if (entries.some((entry) => entry.discoveredFrom === 'observation' && !entry.preparation
    && entry.startedAtMs === state.startedAtMs && historyKey(entry) === historyKey(state))) return true;
  const superseding = entries.find((entry) => entry.deviceId === state.deviceId && entry.preparation === undefined
    && entry.discoveredFrom !== 'backfill' && entry.startedAtMs > state.startedAtMs);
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
    ...mergeSavedCapture(record, state.capture),
    ...restoreTaskCompletion(record, state.completion, evaluation?.completion),
    // A live record with no reading yet has not seen the device since the
    // restart, so the saved stop stands.
    deviceStopped: record.finalProgressValue === null ? state.deviceStopped === true : record.deviceStopped,
    startedAtMs: Math.min(record.startedAtMs, state.startedAtMs),
    // The run began where it stood before the restart, not at the first
    // reading after it. A run saved before any trusted reading keeps the
    // live record's own first trusted reading.
    startProgressValue: state.startProgressValue ?? record.startProgressValue,
    deliveryEvidence: restoreDeliveryEvidence(state.deliveryEvidence),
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

function mergeSavedCapture(
  record: InProgressRecord, capture: PersistedMeteredDeliveryState['capture'],
): Partial<InProgressRecord> {
  if (!capture) return {};
  const progressSamples = new Map(capture.progressSamples);
  for (const sample of record.progressSamples.values()) {
    progressSamples.set(progressSampleBucketMs(sample.atMs), sample);
  }
  return {
    usedDeadlineReserve: capture.usedDeadlineReserve || record.usedDeadlineReserve,
    originalPlan: pickRicherSnapshot(capture.originalPlan, record.originalPlan),
    finalPlan: record.finalPlan ?? capture.finalPlan,
    revisionCount: Math.max(capture.revisionCount, record.revisionCount),
    revisions: [...capture.revisions, ...record.revisions].slice(-MAX_REVISIONS_PER_ENTRY),
    observedIntervals: [...capture.observedIntervals, ...record.observedIntervals],
    progressSamples: rebucketProgressSamples(progressSamples, PROGRESS_SAMPLES_PER_ENTRY_CAP),
    finalProgressValue: record.finalProgressValue ?? capture.finalProgressValue,
    finalProgressDirection: record.finalProgressDirection === 'unknown'
      ? capture.finalProgressDirection : record.finalProgressDirection,
  };
}

export function priceDelivery(
  record: InProgressRecord,
  interval: DeviceDeliveryInterval,
  prices: readonly MeteredPricePeriod[],
): InProgressRecord {
  const { startsAtMs, endsAtMs, drawKw } = interval;
  let cursorMs = startsAtMs;
  const deliveredKWh = record.deliveredKWh + deliveredEnergyKWh(interval);
  let totalCost = record.totalCost;
  let costDisplay = record.costDisplay;
  let hourlyContributions = record.hourlyContributions;
  let deliveryPriceComplete = record.deliveryPriceComplete;
  for (const price of prices) {
    const sliceStartMs = Math.max(cursorMs, price.startMs);
    const sliceEndMs = Math.min(endsAtMs, price.endMs);
    if (sliceEndMs <= sliceStartMs) continue;
    if (sliceStartMs > cursorMs && drawKw > 0) deliveryPriceComplete = false;
    const sliceDeliveredKWh = deliveredEnergyKWh(interval, { startsAtMs: sliceStartMs, endsAtMs: sliceEndMs });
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
  if (cursorMs < endsAtMs && drawKw > 0) deliveryPriceComplete = false;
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
