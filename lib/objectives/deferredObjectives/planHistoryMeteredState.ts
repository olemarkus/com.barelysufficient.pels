import { migrateLegacyHistoryIntervals } from './planHistoryIntervals';
import { isTaskDeliveryEvidence } from './taskDeliveryValidation';
import type { TaskDeliveryEvidence } from '../../../packages/contracts/src/taskDelivery';
import { LEGACY_DELIVERY_EVIDENCE } from './deliveryEvidence';
import type {
  DeferredObjectivePlanHistoryCostDisplay,
  DeferredObjectivePlanHistoryHourStartBooking,
  DeferredObjectivePlanHistoryHourlyContribution,
  DeferredObjectivePlanMetReason,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isCostDisplay, isHourStartBooking, isMetReason, isProgressDirection } from './planHistorySettings';
import type {
  DeferredObjectivePreparationOrigin, DeferredObjectiveSettingsKind,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type { ObjectiveProgressDirectionRead } from '../types';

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

// The last accepted completion of this exact obligation. An unavailable read
// after restart must not replace its time, reason or trusted reading.
type MeteredRunCompletion = {
  objectiveKind: DeferredObjectiveSettingsKind;
  targetValue: number;
  metAtMs: number;
  metReason: DeferredObjectivePlanMetReason | null;
  finalProgressValue: number | null;
  finalProgressDirection: ObjectiveProgressDirectionRead;
};

type MeteredPreparationProgress = Pick<
  MeteredRunCompletion, 'targetValue' | 'finalProgressValue' | 'finalProgressDirection'
>;

export type PersistedMeteredDeliveryState = {
  version: 1;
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
  completion?: MeteredRunCompletion;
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
  return (value.objectiveKind === 'temperature' || value.objectiveKind === 'ev_soc' || value.objectiveKind === 'energy')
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
  const { completion, ...rest } = row;
  const normalized = completion === undefined || isCompletion(completion, row) ? row : rest;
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
  const { preparation: rawPreparation, ...state } = raw;
  if (state.preparationProgress !== undefined
    && (rawPreparation === undefined || !isPreparationProgress(state.preparationProgress))) return undefined;
  if (rawPreparation === undefined) return state;
  const preparation = normalizeDeferredObjectivePreparationOrigin(rawPreparation);
  return preparation && preparation.atMs === state.deadlineAtMs ? { ...state, preparation } : undefined;
};

export const isPersistedMeteredDeliveryState = (raw: unknown): raw is PersistedMeteredDeliveryState => (
  parsePersistedMeteredDeliveryState(raw) !== undefined
);
