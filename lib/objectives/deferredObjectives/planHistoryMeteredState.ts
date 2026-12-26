import { isGoalRun, type RunScope } from './goalRun';
import { migrateLegacyHistoryIntervals } from './planHistoryIntervals';
import { isTaskDeliveryEvidence } from './taskDeliveryValidation';
import type { TaskDeliveryEvidence } from '../../../packages/contracts/src/taskDelivery';
import { LEGACY_DELIVERY_EVIDENCE } from './deliveryEvidence';
import type {
  DeferredObjectivePlanHistoryCostDisplay,
  DeferredObjectivePlanHistoryHourStartBooking,
  DeferredObjectivePlanHistoryHourlyContribution,
  ResolvedDeferredObjectivePlanHistoryProgressSample,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import {
  isCostDisplay, isHourStartBooking, isMetReason, isObservedInterval, isProgressDirection, isRevisionLogEntry,
  isRevisionSnapshot, withoutRetiredEnergyNeed,
} from './planHistorySettings';
import type {
  DeferredObjectivePreparationOrigin,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type { SavedTaskCompletion } from './taskCompletion';
import type { InProgressRecord } from './planHistoryInProgressState';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { MAX_REVISIONS_PER_ENTRY } from './planHistoryRevisions';
import { PROGRESS_SAMPLES_PER_ENTRY_CAP } from './planHistoryProgressSamples';
import { isDeferredObjectiveKind } from '../types';

/**
 * What the run set out to need, as saved with its in-progress delivery.
 * `known` is the captured requirement. `unknown` means the original
 * requirement cannot be recovered from remaining need. `learning` means the run
 * had not stated one yet when it was saved, had been delivered nothing and had
 * a trusted start reading, which it carries as the anchor the restart gate in
 * `backfillCommitment` compares against. A learning run with delivery or with
 * no trusted start is saved as unknown (`toPersistedCommitment` in
 * `planHistoryMeteredRun.ts`).
 */
export type MeteredRunCommitment =
  | { kind: 'known'; kwh: number }
  | { kind: 'unknown' }
  | { kind: 'learning'; startProgressValue: number };

type MeteredPreparationProgress = Pick<
  SavedTaskCompletion, 'targetValue' | 'finalProgressValue' | 'finalProgressDirection'
>;

/** The bounded history already observed when the app stopped. */
export type CapturedRun = Pick<InProgressRecord,
  'objectiveKind' | 'targetValue' | 'finalProgressValue' | 'finalProgressDirection'
  | 'usedDeadlineReserve' | 'observedIntervals' | 'originalPlan' | 'finalPlan'
  | 'revisionCount' | 'revisions' | 'hasDeliveryContribution'
> & {
  progressSamples: [number, ResolvedDeferredObjectivePlanHistoryProgressSample][];
};

export type PersistedMeteredDeliveryState = RunScope & {
  version: 1;
  capture?: CapturedRun;
  deliveryEvidence: TaskDeliveryEvidence;
  commitment: MeteredRunCommitment;
  deviceId: string;
  deadlineAtMs: number;
  preparation?: DeferredObjectivePreparationOrigin;
  preparationProgress?: MeteredPreparationProgress;
  startedAtMs: number;
  // The run's first trusted progress reading, or null when none was trusted
  // before the save. After a restart it stays the run's start reading.
  startProgressValue: number | null;
  completion?: SavedTaskCompletion;
  // The last reading had the device stopped short of the target at its own
  // limit (`RecordedTaskCompletion.deviceStopped`). Absent: it had not.
  deviceStopped?: true;
  deliveredKWh: number;
  totalCost: number;
  costDisplay: DeferredObjectivePlanHistoryCostDisplay | null;
  deliveryPriceComplete: boolean;
  hourlyContributions: DeferredObjectivePlanHistoryHourlyContribution[];
  // Hours whose start the run already saw, so a restart inside one of them
  // does not book that hour again from a plan revised after it began.
  hourStartBookings: DeferredObjectivePlanHistoryHourStartBooking[];
};

const isCommitment = (value: unknown): value is MeteredRunCommitment => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return candidate.kind === 'unknown'
    || (candidate.kind === 'learning' && isFiniteNumber(candidate.startProgressValue))
    || (candidate.kind === 'known' && isFiniteNumber(candidate.kwh) && candidate.kwh >= 0);
};

const isCompletionTime = (value: unknown, row: Record<string, unknown>): boolean => (
  isFiniteNumber(value) && isFiniteNumber(row.startedAtMs) && isFiniteNumber(row.deadlineAtMs)
    && value >= row.startedAtMs && value <= row.deadlineAtMs
);

const isCompletion = (completion: unknown, row: Record<string, unknown>): boolean => {
  if (!completion || typeof completion !== 'object') return false;
  const value = completion as Record<string, unknown>;
  return isDeferredObjectiveKind(value.objectiveKind)
    && isFiniteNumber(value.targetValue)
    && isCompletionTime(value.metAtMs, row)
    && (value.metReason === null || isMetReason(value.metReason))
    && (value.finalProgressValue === null || isFiniteNumber(value.finalProgressValue))
    && isProgressDirection(value.finalProgressDirection);
};

const isPreparationProgress = (raw: unknown): raw is MeteredPreparationProgress => {
  if (!raw || typeof raw !== 'object') return false;
  const value = raw as Record<string, unknown>;
  return isFiniteNumber(value.targetValue)
    && (value.finalProgressValue === null || isFiniteNumber(value.finalProgressValue))
    && isProgressDirection(value.finalProgressDirection);
};

/**
 * Upgrade rows saved before a field existed without throwing away their
 * measured delivery: no commitment reads as unknown, no delivery evidence as
 * legacy, no start progress as untrusted, no hour-start bookings as none
 * captured. A row saved as `unknown` stays unknown: every run an older build
 * saved while still learning was written that way, and nothing in the row can
 * show its requirement is still the original.
 *
 * Accepted one-time artifact: a run in flight when a device first upgrades to
 * the build that records hour-start bookings restores with none, so its
 * finalized entry carries only the hours that began after the upgrade, and the
 * readers take that list as complete (earlier hours read "Not scheduled", the
 * logged planned total runs low, the coverage line is hidden). Every later run
 * records from its first hour.
 */
export const migrateMeteredDeliveryState = (raw: unknown): unknown => {
  if (!raw || typeof raw !== 'object') return raw;
  const row = raw as Record<string, unknown>;
  // A corrupt completion must not discard otherwise usable metered delivery.
  // One saved as met at the car's own charge limit is dropped too: a car
  // stopped short of the target has not met the task, so the run resumes unmet.
  const { completion, ...rest } = row;
  const normalized = completion === undefined
    || (isCompletion(completion, row) && (completion as Record<string, unknown>).metReason !== 'observed_limit')
    ? row : rest;
  if ('version' in normalized) return normalized;
  return {
    ...normalized,
    version: 1,
    ...('commitment' in normalized ? {} : { commitment: { kind: 'unknown' } }),
    ...('deliveryEvidence' in normalized ? {} : { deliveryEvidence: LEGACY_DELIVERY_EVIDENCE }),
    ...('startProgressValue' in normalized ? {} : { startProgressValue: null }),
    hourStartBookings: 'hourStartBookings' in normalized
      ? migrateLegacyHistoryIntervals(normalized.hourStartBookings) : [],
    ...('hourlyContributions' in normalized
      ? { hourlyContributions: migrateLegacyHistoryIntervals(normalized.hourlyContributions) } : {}),
  };
};

const isSamplePair = (pair: unknown): boolean => (
  Array.isArray(pair) && pair.length === 2 && isFiniteNumber(pair[0])
    && isUnknownRecord(pair[1]) && isFiniteNumber(pair[1].atMs) && isFiniteNumber(pair[1].value)
);

const isCapturedRun = (raw: unknown): raw is CapturedRun => {
  if (!isUnknownRecord(raw)) return false;
  return isDeferredObjectiveKind(raw.objectiveKind)
    && typeof raw.usedDeadlineReserve === 'boolean'
    && typeof raw.hasDeliveryContribution === 'boolean'
    && hasCapturedTrajectory(raw)
    && hasCapturedPlans(raw)
    && isPreparationProgress(raw);
};

const hasCapturedTrajectory = (raw: Record<string, unknown>): boolean => (
  Array.isArray(raw.observedIntervals) && raw.observedIntervals.every(isObservedInterval)
    && Array.isArray(raw.progressSamples) && raw.progressSamples.length <= PROGRESS_SAMPLES_PER_ENTRY_CAP
    && raw.progressSamples.every(isSamplePair)
);

const hasCapturedPlans = (raw: Record<string, unknown>): boolean => (
  (raw.originalPlan === null || isRevisionSnapshot(raw.originalPlan))
    && (raw.finalPlan === null || isRevisionSnapshot(raw.finalPlan))
    && isFiniteNumber(raw.revisionCount) && raw.revisionCount >= 0
    && Array.isArray(raw.revisions) && raw.revisions.length <= MAX_REVISIONS_PER_ENTRY
    && raw.revisions.every(isRevisionLogEntry)
);

const isTone = (value: unknown): boolean => (
  value === 'cheap' || value === 'normal' || value === 'expensive'
);

const isHourlyContribution = (value: unknown): value is DeferredObjectivePlanHistoryHourlyContribution => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return isFiniteNumber(candidate.atMs)
    && isFiniteNumber(candidate.endsAtMs) && candidate.endsAtMs > candidate.atMs
    && isFiniteNumber(candidate.deliveredKWh)
    && candidate.deliveredKWh >= 0
    && isFiniteNumber(candidate.priceValue)
    && isTone(candidate.tone);
};

const isContributionList = (value: unknown): boolean => (
  Array.isArray(value) && value.every(isHourlyContribution)
);

// The run's window and start anchor.
const hasValidRunWindow = (candidate: Record<string, unknown>): boolean => (
  isFiniteNumber(candidate.deadlineAtMs)
    && isFiniteNumber(candidate.startedAtMs)
    && (candidate.startProgressValue === null || isFiniteNumber(candidate.startProgressValue))
    && (candidate.completion === undefined || isCompletion(candidate.completion, candidate))
);

// Both per-hour lists; the bookings share the finalized entry's guard.
const hasValidHourLists = (candidate: Record<string, unknown>): boolean => (
  isContributionList(candidate.hourlyContributions)
    && Array.isArray(candidate.hourStartBookings)
    && candidate.hourStartBookings.every(isHourStartBooking)
);

const hasValidDeliveryEvidence = (candidate: Record<string, unknown>): boolean => (
  isTaskDeliveryEvidence(candidate.deliveryEvidence)
    && isCommitment(candidate.commitment)
);

const isMeteredDeliveryStateBase = (
  value: unknown,
): value is Omit<PersistedMeteredDeliveryState, 'preparation'> & { preparation?: unknown } => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return candidate.version === 1
    && hasValidDeliveryEvidence(candidate)
    && typeof candidate.deviceId === 'string'
    && candidate.deviceId.length > 0
    && hasValidRunWindow(candidate)
    && isFiniteNumber(candidate.deliveredKWh)
    && candidate.deliveredKWh >= 0
    && isFiniteNumber(candidate.totalCost)
    && (candidate.costDisplay === null || isCostDisplay(candidate.costDisplay))
    && typeof candidate.deliveryPriceComplete === 'boolean'
    && hasValidHourLists(candidate);
};

export const parsePersistedMeteredDeliveryState = (raw: unknown): PersistedMeteredDeliveryState | undefined => {
  if (!isMeteredDeliveryStateBase(raw)) return undefined;
  if (raw.run !== undefined && !isGoalRun(raw.run)) return undefined;
  // Any other value of the stop flag reads as no stop rather than discarding the row.
  const { preparation: rawPreparation, capture, deviceStopped, ...rest } = raw;
  const core = deviceStopped === true ? { ...rest, deviceStopped } : rest;
  const state = isCapturedRun(capture) ? { ...core, capture: withoutRetiredEnergyNeed(capture) } : core;
  if (state.preparationProgress !== undefined
    && (rawPreparation === undefined || !isPreparationProgress(state.preparationProgress))) return undefined;
  if (rawPreparation === undefined) return state;
  const preparation = normalizeDeferredObjectivePreparationOrigin(rawPreparation);
  return preparation && preparation.atMs === state.deadlineAtMs ? { ...state, preparation } : undefined;
};
