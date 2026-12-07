import { migrateLegacyHistoryIntervals } from './planHistoryIntervals';
import { migrateLegacyRevisionIntervals } from '../../../packages/shared-domain/src/deferredObjectiveActivePlanShape';
import { isTaskDeliveryExplanation } from './taskDeliveryValidation';
import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanStatusV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  DeferredObjectivePlanHistoryCostDisplay,
  DeferredObjectivePlanHistoryDiscoveredFrom,
  DeferredObjectivePlanHistoryEntry,
  DeferredObjectivePlanHistoryHourStartBooking,
  DeferredObjectivePlanHistoryHourlyContribution,
  DeferredObjectivePlanHistoryHourlyTone,
  DeferredObjectivePlanHistoryObservedInterval,
  DeferredObjectivePlanHistoryProgressSample,
  DeferredObjectivePlanHistoryRecord,
  DeferredObjectivePlanHistoryRevisionLogEntry,
  DeferredObjectivePlanHistoryRevisionSnapshot,
  DeferredObjectivePlanHistoryV7,
  DeferredObjectivePlanMetReason,
  DeferredObjectivePlanOutcome,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { toPlanHistoryRecord } from '../../../packages/shared-domain/src/deferredPlanHistoryResolvedView';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';

// v7 records explicit schedule, booking and contribution interval ends. Legacy
// history keeps its measured cost and hourly geometry; v3-v5 additionally mark
// causal evidence as unrecorded rather than reconstructing an explanation.
export const DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION = 7 as const;

const createEmptyDeferredObjectivePlanHistory = (): DeferredObjectivePlanHistoryV7 => ({
  version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION,
  entries: [],
});

const isOutcome = (value: unknown): value is DeferredObjectivePlanOutcome => (
  value === 'met'
    || value === 'missed'
    || value === 'device_idle'
    || value === 'abandoned'
    || value === 'replaced'
    || value === 'unknown'
);

export const isMetReason = (value: unknown): value is DeferredObjectivePlanMetReason => (
  value === 'stalled' || value === 'stalled_device_capped' || value === 'observed_limit'
);

const isFiniteOrNull = (value: unknown): value is number | null => (
  value === null || isFiniteNumber(value)
);

const isObjectiveKind = (value: unknown): value is 'temperature' | 'ev_soc' => (
  value === 'temperature' || value === 'ev_soc'
);

const isDiscoveredFrom = (value: unknown): value is DeferredObjectivePlanHistoryDiscoveredFrom => (
  value === 'observation' || value === 'backfill'
);

const isObservedInterval = (value: unknown): value is DeferredObjectivePlanHistoryObservedInterval => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.fromMs) && isFiniteNumber(v.toMs);
};

const isPlanStatus = (value: unknown): value is DeferredObjectiveActivePlanStatusV1 => (
  value === 'at_risk'
    || value === 'cannot_meet'
    || value === 'invalid'
    || value === 'on_track'
    || value === 'satisfied'
);

export const isProgressDirection = (value: unknown): boolean => (
  value === 'increasing' || value === 'decreasing' || value === 'unknown'
);

const isPlanHour = (value: unknown): value is DeferredObjectivePlanInterval => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.startsAtMs)
    && isFiniteNumber(v.endsAtMs) && v.endsAtMs > v.startsAtMs
    && isFiniteNumber(v.plannedKWh);
};

const isRevisionSnapshot = (
  value: unknown,
): value is DeferredObjectivePlanHistoryRevisionSnapshot => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.hours) || !v.hours.every(isPlanHour)) return false;
  if (!isFiniteNumber(v.energyNeededKWh)) return false;
  if (!isPlanStatus(v.planStatus)) return false;
  if (!isFiniteNumber(v.revisedAtMs)) return false;
  if (v.progressDirection !== undefined && !isProgressDirection(v.progressDirection)) return false;
  // `kwhPerUnitMean` added in v4. Optional — absence is the legacy shape.
  // When present it must be a finite positive number (kWh/°C or kWh/%);
  // anything else means the persisted snapshot was tampered with so drop it.
  if (v.kwhPerUnitMean !== undefined
    && (!isFiniteNumber(v.kwhPerUnitMean) || v.kwhPerUnitMean <= 0)) return false;
  if (!hasValidBudgetSignalFields(v)) return false;
  return hasValidMissAttributionFields(v);
};

// The two budget signals a snapshot can carry, both optional.
//
// `floorShortfallCause` (v2.9.1) is what every newly finalized entry carries —
// the producer-resolved reason the floor fell short.
// `dailyBudgetExhaustedBucketCount` (v2.7.2 PR 3) is RETIRED: nothing writes it
// any more, but history persisted by an older build still has it and must not
// be dropped on read, so the count is still accepted when finite and
// non-negative (including zero, which round-tripping tools can emit).
//
// Split out of `isRevisionSnapshot` to keep that guard under the
// cyclomatic-complexity cap.
// Keyed by the contract union so adding a cause fails to COMPILE here rather
// than silently reading as unknown and dropping the revision. The literal set
// has to live on this side: `packages/contracts` is types-only at runtime, so
// it cannot export a value for the guard to import.
const FLOOR_SHORTFALL_CAUSES: Record<DeferredObjectiveActivePlanFloorShortfallCause, true> = {
  budget: true,
  step_power: true,
  estimate: true,
  time_capacity: true,
  higher_priority_load: true,
  none: true,
};

const isFloorShortfallCause = (value: unknown): boolean => (
  typeof value === 'string' && Object.hasOwn(FLOOR_SHORTFALL_CAUSES, value)
);

const hasValidBudgetSignalFields = (v: Record<string, unknown>): boolean => {
  if (v.floorShortfallCause !== undefined && !isFloorShortfallCause(v.floorShortfallCause)) return false;
  return v.dailyBudgetExhaustedBucketCount === undefined
    || (isFiniteNumber(v.dailyBudgetExhaustedBucketCount)
      && v.dailyBudgetExhaustedBucketCount >= 0);
};

// Miss-attribution provenance added in v2.7.4. All optional — absence is the
// legacy shape. `rateConfidence` is the learned-rate band the run was planned
// against; `acceptedSamples` the count behind it (positive when written, but
// the validator accepts zero so round-tripped fixtures aren't dropped);
// `planningSpeedKw` the committed full-hour floor (kW, finite positive);
// `energyExpectedKWh` the mean-based plan total threaded from the live revision
// at finalize so the shared attribution helper can compare delivery against the
// mean rather than the buffered `plannedKWh` sum (must be finite positive when
// present — zero / negative / NaN means the persisted snapshot was tampered
// with so drop it). Split out of `isRevisionSnapshot` to keep that guard under
// the complexity cap.
const hasValidMissAttributionFields = (v: Record<string, unknown>): boolean => {
  if (v.rateConfidence !== undefined
    && v.rateConfidence !== 'low'
    && v.rateConfidence !== 'medium'
    && v.rateConfidence !== 'high') return false;
  if (v.acceptedSamples !== undefined
    && (!isFiniteNumber(v.acceptedSamples) || v.acceptedSamples < 0)) return false;
  if (v.planningSpeedKw !== undefined
    && (!isFiniteNumber(v.planningSpeedKw) || v.planningSpeedKw <= 0)) return false;
  if (v.energyExpectedKWh !== undefined
    && (!isFiniteNumber(v.energyExpectedKWh) || v.energyExpectedKWh <= 0)) return false;
  return true;
};

const isProgressSample = (
  value: unknown,
): value is DeferredObjectivePlanHistoryProgressSample => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.atMs) && isFiniteOrNull(v.valueC) && isFiniteOrNull(v.valuePercent);
};

const isResolvedProgressSample = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.atMs) && isFiniteOrNull(v.value);
};

const isRevisionLogEntry = (
  value: unknown,
): value is DeferredObjectivePlanHistoryRevisionLogEntry => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.atMs)
    && typeof v.reasonId === 'string'
    && v.reasonId.length > 0
    && isFiniteNumber(v.hoursAdded)
    && isFiniteNumber(v.hoursRemoved);
};

const isHourlyTone = (value: unknown): value is DeferredObjectivePlanHistoryHourlyTone => (
  value === 'cheap' || value === 'normal' || value === 'expensive'
);

// Per-hour delivery contribution shape persisted on v4 entries. Recorder
// writes hour-aligned `atMs` (positive), non-negative `deliveredKWh`, finite
// `priceValue`, and a resolved tone (the meter integrator only emits a priced
// contribution when its hour-price resolver succeeds).
// A tampered payload could smuggle NaN price into the postmortem totals or
// an unknown tone string into the bar-strip colour mapper; reject those at
// the persistence boundary.
const isHourlyContribution = (
  value: unknown,
): value is DeferredObjectivePlanHistoryHourlyContribution => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.atMs)
    && v.atMs > 0
    && isFiniteNumber(v.endsAtMs) && v.endsAtMs > v.atMs
    && isFiniteNumber(v.deliveredKWh)
    && v.deliveredKWh >= 0
    && isFiniteNumber(v.priceValue)
    && isHourlyTone(v.tone);
};

// Per-hour booking at hour start. The recorder writes an hour-aligned `atMs`
// and a non-negative `bookedKWh` (zero for an hour the plan in force booked
// nothing for). A NaN or negative booking would corrupt the planned total and
// the strip's bar heights, so the whole entry is rejected, as for
// `hourlyContributions`. Optional: absence is the pre-field shape, and readers
// fall back to the final revision's hours. The one guard for both persisted
// homes of a booking: the finalized entry here and the in-progress row in
// `planHistoryMeteredState.ts`.
export const isHourStartBooking = (value: unknown): value is DeferredObjectivePlanHistoryHourStartBooking => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.atMs) && v.atMs >= 0
    && isFiniteNumber(v.endsAtMs) && v.endsAtMs > v.atMs
    && isFiniteNumber(v.bookedKWh) && v.bookedKWh >= 0;
};

const hasValidHourStartBookings = (v: Record<string, unknown>): boolean => (
  v.hourStartBookings === undefined
    || (Array.isArray(v.hourStartBookings) && v.hourStartBookings.every(isHourStartBooking))
);

// Both history stores accept an empty unit for a price source without a currency label.
export const isCostDisplay = (value: unknown): value is DeferredObjectivePlanHistoryCostDisplay => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.unit === 'string' && isFiniteNumber(v.divisor) && v.divisor > 0;
};

// Delivery/cost trio (`deliveredKWh`, `totalCost`, `costDisplay`). All optional;
// each is rejected only when present-but-malformed so a legacy entry (any subset
// absent) still loads. Split out of `hasValidV4Extensions` to keep that
// validator under the branch-complexity cap.
const hasValidCostFields = (v: Record<string, unknown>): boolean => {
  if (v.deliveredKWh !== undefined
    && (!isFiniteNumber(v.deliveredKWh) || v.deliveredKWh < 0)) return false;
  if (v.totalCost !== undefined && !isFiniteNumber(v.totalCost)) return false;
  if (v.costDisplay !== undefined && !isCostDisplay(v.costDisplay)) return false;
  return true;
};

const hasValidV4Extensions = (v: Record<string, unknown>): boolean => {
  if (v.progressDirection !== undefined && !isProgressDirection(v.progressDirection)) return false;
  if (v.progressSamples !== undefined
    && (!Array.isArray(v.progressSamples) || !v.progressSamples.every(isProgressSample))) return false;
  if (!hasValidCostFields(v)) return false;
  if (v.revisions !== undefined
    && (!Array.isArray(v.revisions) || !v.revisions.every(isRevisionLogEntry))) return false;
  // v4 hourly-contribution strip: drop the whole entry when any contribution
  // is malformed so the postmortem bar strip can trust the persisted shape.
  // Per-entry "drop only the bad row" would be friendlier but is overkill —
  // the recorder writes via a single helper (`appendHourlyContribution`) that
  // can't produce mixed-shape rows in practice, so a malformed row signals
  // tampering or downgrade, not partial corruption.
  if (v.hourlyContributions !== undefined
    && (!Array.isArray(v.hourlyContributions)
      || !v.hourlyContributions.every(isHourlyContribution))) return false;
  return hasValidHourStartBookings(v);
};

const isRevisionSnapshotOrNull = (
  value: unknown,
): value is DeferredObjectivePlanHistoryRevisionSnapshot | null => (
  value === null || isRevisionSnapshot(value)
);

const hasValidIdentity = (v: Record<string, unknown>): boolean => (
  typeof v.deviceId === 'string'
    && (v.deviceName === null || typeof v.deviceName === 'string')
    && isObjectiveKind(v.objectiveKind)
    && v.preparation === undefined
);

const hasValidTargets = (v: Record<string, unknown>): boolean => (
  isFiniteOrNull(v.targetTemperatureC) && isFiniteOrNull(v.targetPercent)
);

const hasValidTimestamps = (v: Record<string, unknown>): boolean => (
  isFiniteNumber(v.deadlineAtMs)
    && isFiniteNumber(v.startedAtMs)
    && isFiniteNumber(v.finalizedAtMs)
    && isFiniteOrNull(v.metAtMs)
);

const hasValidProgress = (v: Record<string, unknown>): boolean => (
  isFiniteOrNull(v.startProgressC)
    && isFiniteOrNull(v.startProgressPercent)
    && isFiniteOrNull(v.finalProgressC)
    && isFiniteOrNull(v.finalProgressPercent)
    && isFiniteNumber(v.initialEnergyNeededKWh)
    // Optional; when present it must be a finite positive number. Anything else
    // means the persisted entry was tampered with, so drop it — same rule as
    // the snapshot-level `energyExpectedKWh`.
    && (v.initialEnergyExpectedKWh === undefined
      || (isFiniteNumber(v.initialEnergyExpectedKWh) && v.initialEnergyExpectedKWh > 0))
);

const hasValidOutcome = (v: Record<string, unknown>): boolean => {
  if (!isOutcome(v.outcome)) return false;
  if (typeof v.usedDeadlineReserve !== 'boolean') return false;
  // `metReason` is optional and only meaningful on `met` outcomes. Reject
  // entries that carry it on any other outcome (treat as schema tamper)
  // so the consumer never has to disambiguate "stalled but missed".
  if (v.metReason !== undefined) {
    if (!isMetReason(v.metReason)) return false;
    if (v.outcome !== 'met') return false;
  }
  return true;
};

const hasValidCoverage = (v: Record<string, unknown>): boolean => (
  Array.isArray(v.observedIntervals)
    && v.observedIntervals.every(isObservedInterval)
    && isDiscoveredFrom(v.discoveredFrom)
);

const hasValidPlanSnapshots = (v: Record<string, unknown>): boolean => (
  isRevisionSnapshotOrNull(v.originalPlan) && isRevisionSnapshotOrNull(v.finalPlan)
);

const isPlanHistoryEntry = (value: unknown): value is DeferredObjectivePlanHistoryEntry => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return hasValidIdentity(v)
    && hasValidTargets(v)
    && hasValidTimestamps(v)
    && hasValidProgress(v)
    && hasValidOutcome(v)
    && v.outcome !== 'device_idle'
    && hasValidCoverage(v)
    && typeof v.id === 'string'
    && v.id.length > 0
    && hasValidPlanSnapshots(v)
    && hasValidV4Extensions(v);
};

const hasValidRecordValues = (v: Record<string, unknown>): boolean => (
  typeof v.id === 'string'
    && v.id.length > 0
    && typeof v.deviceId === 'string'
    && (v.objectiveKind === undefined || isObjectiveKind(v.objectiveKind) || v.objectiveKind === 'energy')
    && isFiniteOrNull(v.targetValue)
    && isFiniteOrNull(v.startProgressValue)
    && isFiniteOrNull(v.finalProgressValue)
);

const hasValidRecordProgress = (v: Record<string, unknown>): boolean => (
  hasValidProgress({
    ...v,
    startProgressC: v.startProgressValue,
    startProgressPercent: null,
    finalProgressC: v.finalProgressValue,
    finalProgressPercent: null,
  })
    && (v.progressSamples === undefined
      || (Array.isArray(v.progressSamples) && v.progressSamples.every(isResolvedProgressSample)))
);

const hasValidRecordExtensions = (v: Record<string, unknown>): boolean => (
  hasValidCostFields(v)
    && (v.progressDirection === undefined || isProgressDirection(v.progressDirection))
    && (v.revisions === undefined
      || (Array.isArray(v.revisions) && v.revisions.every(isRevisionLogEntry)))
    && (v.hourlyContributions === undefined
      || (Array.isArray(v.hourlyContributions) && v.hourlyContributions.every(isHourlyContribution)))
    && hasValidHourStartBookings(v)
);

const hasValidDeviceIdleOutcome = (v: Record<string, unknown>): boolean => (
  v.outcome !== 'device_idle' || (
    v.objectiveKind === 'energy' && v.discoveredFrom === 'observation' && v.metAtMs === null
      && isFiniteNumber(v.targetValue) && isFiniteNumber(v.finalProgressValue)
      && v.finalProgressValue >= 0 && v.targetValue > v.finalProgressValue
      && isTaskDeliveryExplanation(v.deliveryExplanation) && v.deliveryExplanation.kind === 'recorded'
  )
);

const isPlanHistoryRecord = (
  value: unknown,
): value is Omit<DeferredObjectivePlanHistoryRecord, 'preparation'> & { preparation?: unknown } => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (!hasValidRecordValues(v)) return false;
  if (!hasValidTimestamps(v) || !hasValidRecordProgress(v)) return false;
  if (!hasValidOutcome(v) || v.outcome === 'unknown') return false;
  if (!hasValidCoverage(v) || !hasValidPlanSnapshots(v)) return false;
  return hasValidRecordExtensions(v) && hasValidDeviceIdleOutcome(v)
    && (v.deliveryExplanation === undefined || isTaskDeliveryExplanation(v.deliveryExplanation));
};

// v3 and v4 entries share the same validation function: the v4-only fields
// (`progressSamples`, `deliveredKWh`, `totalCost`, `revisions[]`,
// `revisionSnapshot.kwhPerUnitMean`) are all optional, so v3 entries
// satisfy the legacy validator. v3/v4 → v5 also compacts the kind-split values
// while retaining every validated optional extension.
const upgradeCompactRecord = (
  entry: Omit<DeferredObjectivePlanHistoryRecord, 'preparation'> & { preparation?: unknown },
): DeferredObjectivePlanHistoryRecord | null => {
  const { preparation: rawPreparation, ...record } = entry;
  const preparation = normalizeDeferredObjectivePreparationOrigin(rawPreparation);
  if (rawPreparation !== undefined && (!preparation || preparation.atMs !== record.deadlineAtMs)) return null;
  return toPlanHistoryRecord({
    ...record,
    ...(preparation ? { preparation } : {}),
    deliveryExplanation: 'deliveryExplanation' in record
      ? record.deliveryExplanation : { kind: 'legacy_unrecorded' },
  });
};
const lacksDeliveryExplanation = (entry: unknown): boolean => (
  !entry || typeof entry !== 'object' || !('deliveryExplanation' in entry)
);

const migrateLegacyRecordIntervals = (raw: unknown): unknown => {
  if (!raw || typeof raw !== 'object') return raw;
  const record = raw as Record<string, unknown>;
  return {
    ...record,
    originalPlan: migrateLegacyRevisionIntervals(record.originalPlan, record.deadlineAtMs),
    finalPlan: migrateLegacyRevisionIntervals(record.finalPlan, record.deadlineAtMs),
    ...(record.hourStartBookings === undefined ? {} : {
      hourStartBookings: migrateLegacyHistoryIntervals(record.hourStartBookings),
    }),
    ...(record.hourlyContributions === undefined ? {} : {
      hourlyContributions: migrateLegacyHistoryIntervals(record.hourlyContributions),
    }),
  };
};

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
const normalizeV3OrV4 = (entries: unknown[]): DeferredObjectivePlanHistoryRecord[] => {
  const normalized: DeferredObjectivePlanHistoryRecord[] = [];
  for (const entry of entries) {
    if (isPlanHistoryRecord(entry)) {
      const record = upgradeCompactRecord(entry);
      if (record) normalized.push(record);
      continue;
    }
    if (isPlanHistoryEntry(entry)) normalized.push(toPlanHistoryRecord(entry));
  }
  return normalized;
};
/* eslint-enable functional/immutable-data */

export const normalizeDeferredObjectivePlanHistory = (
  raw: unknown,
): DeferredObjectivePlanHistoryV7 => {
  if (!raw || typeof raw !== 'object') return createEmptyDeferredObjectivePlanHistory();
  const r = raw as Record<string, unknown>;
  if ((r.version === 6 || r.version === DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION)
    && Array.isArray(r.entries) && r.entries.some(lacksDeliveryExplanation)) {
    return createEmptyDeferredObjectivePlanHistory();
  }
  if (!Array.isArray(r.entries)) return createEmptyDeferredObjectivePlanHistory();
  // v3/v4 reads upgrade to compact v5 in-place. New fields stay absent on
  // legacy entries (graceful degrade per `feedback_homey_sdk_unreliable`).
  if ([3, 4, 5, 6, DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION].includes(r.version as number)) {
    return {
      version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION,
      entries: normalizeV3OrV4(r.version === DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION
        ? r.entries : r.entries.map(migrateLegacyRecordIntervals)),
    };
  }
  return createEmptyDeferredObjectivePlanHistory();
};

/** Strict persistence parser. One malformed row makes the SDK read
 * unavailable so a partial snapshot can never be written over full history. */
export type DeferredObjectivePlanHistoryParseResult =
  | { state: 'resolved'; snapshot: DeferredObjectivePlanHistoryV7 }
  | { state: 'unavailable' };

export const parseDeferredObjectivePlanHistory = (
  raw: unknown,
): DeferredObjectivePlanHistoryParseResult => {
  if (!raw || typeof raw !== 'object') return { state: 'unavailable' };
  const candidate = raw as Record<string, unknown>;
  if (!Array.isArray(candidate.entries)) return { state: 'unavailable' };
  if (![3, 4, 5, 6, DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION].includes(candidate.version as number)) {
    return { state: 'unavailable' };
  }
  const normalized = normalizeDeferredObjectivePlanHistory(raw);
  if (normalized.entries.length !== candidate.entries.length) return { state: 'unavailable' };
  return { state: 'resolved', snapshot: normalized };
};
