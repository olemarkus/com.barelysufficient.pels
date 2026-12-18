import type { PowerTrackerState } from './tracker';
import { CAPACITY_QUARTER_MS } from '../../packages/shared-domain/src/settings/capacityPeriod';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import type { SustainableHeatingPowerSample } from '../../packages/contracts/src/objectiveProfileTypes';
import { SUSTAINABLE_HEATING_POWER_SAMPLE_LIMIT } from './trackerTypes';
import { isNumberMap, isPlainObjectRecord } from '../utils/appTypeGuards';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

// The parse boundary for a persisted power-tracker state: the plausibility guard
// the tracker store reads with. Only `lib/power` reads a tracker state, so it
// lives here.

const SOLAR_RECORD_FIELDS = [
  'generationBuckets',
  'exportBuckets',
  'generationDailyTotals',
  'exportDailyTotals',
] as const;

// A retained solar kWh entry must be a finite, non-negative number — anything
// else would NaN-poison the prune fold (`foldAgedHourIntoDay` sums it into the
// daily total) or smuggle negative energy past the write-side clamps.
const isValidSolarKWh = (entry: unknown): entry is number => isFiniteNumber(entry) && entry >= 0;

/** null = the whole field is junk; otherwise the record with junk KEYS dropped. */
function sanitizeSolarRecord(field: unknown): Record<string, unknown> | null {
  if (!isPlainObjectRecord(field)) return null;
  const entries = Object.entries(field);
  const validEntries = entries.filter(([, entry]) => isValidSolarKWh(entry));
  if (validEntries.length === entries.length) return field;
  return Object.fromEntries(validEntries);
}

/**
 * Field- and key-level normalization for the optional solar families: a junk
 * value never fails the whole `isPlausiblePowerTrackerState` guard — an all-or-nothing
 * reject there would discard the entire tracker (billed import history
 * included) and let the next persist overwrite it. Granularity:
 *
 * - A field that is not a plain record (arrays, class instances, scalars) is
 *   dropped whole.
 * - Within a record, each retained VALUE must be a finite number ≥ 0 —
 *   offending keys are dropped, the rest of the record survives (a junk hour
 *   must not cost the healthy hours around it, and must never reach the prune
 *   fold where it would NaN-poison the daily total).
 * - `lastGenerationW` must be a finite number ≥ 0 or it is dropped.
 *
 * Non-object inputs and clean states pass through untouched (same reference).
 */
export function sanitizePowerTrackerSolarFields(value: unknown): unknown {
  if (!isUnknownRecord(value)) return value;
  const blob = value;
  const patches = SOLAR_RECORD_FIELDS.flatMap((field) => {
    const current = blob[field];
    if (current === undefined) return [];
    const sanitizedField = sanitizeSolarRecord(current);
    return sanitizedField === current ? [] : [[field, sanitizedField] as const];
  });
  const badLatch = blob.lastGenerationW !== undefined && !isValidSolarKWh(blob.lastGenerationW);
  if (patches.length === 0 && !badLatch) return value;
  const sanitized = { ...blob };
  for (const [field, patch] of patches) {
    if (patch === null) {
      delete sanitized[field]; // eslint-disable-line functional/immutable-data
    } else {
      sanitized[field] = patch; // eslint-disable-line functional/immutable-data
    }
  }
  if (badLatch) delete sanitized.lastGenerationW; // eslint-disable-line functional/immutable-data
  return sanitized;
}

type UnknownPredicate = (value: unknown) => boolean;

const isOptional = (value: unknown, predicate: UnknownPredicate): boolean => (
  value === undefined || predicate(value)
);

const isOptionalArrayOf = (value: unknown, predicate: UnknownPredicate): boolean => (
  value === undefined || (Array.isArray(value) && value.every(predicate))
);

const isOptionalFiniteNumber = (value: unknown): boolean => (
  isOptional(value, isFiniteNumber)
);

const isOptionalNumberMap = (value: unknown): boolean => (
  isOptional(value, isNumberMap)
);

const isPowerTrackerMeterIdentity = (value: unknown): boolean => {
  if (!isPlainObjectRecord(value)) return false;
  const source = value.powerSource;
  const meterDeviceId = value.meterDeviceId;
  return (source === 'homey_energy' || source === 'flow')
    && (meterDeviceId === null || (typeof meterDeviceId === 'string' && meterDeviceId.length > 0));
};

const isHourlyAverage = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.sum)
  && isFiniteNumber(value.count)
);

const isHourlyAverageMap = (value: unknown): boolean => (
  isPlainObjectRecord(value) && Object.values(value).every(isHourlyAverage)
);

const isOptionalHourlyAverageMap = (value: unknown): boolean => (
  isOptional(value, isHourlyAverageMap)
);

const isDeviceBucketMap = (value: unknown): boolean => (
  isPlainObjectRecord(value) && Object.values(value).every(isNumberMap)
);

const isUnreliablePeriod = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.start)
  && isFiniteNumber(value.end)
);

const isObjectiveProfileConfidence = (value: unknown): boolean => (
  value === 'low' || value === 'medium' || value === 'high'
);

const isObjectiveProfileProgressDirection = (value: unknown): boolean => (
  value === 'increasing' || value === 'decreasing'
);

const isObjectiveProfileStat = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.sampleCount)
  && isFiniteNumber(value.mean)
  && isFiniteNumber(value.m2)
  && isFiniteNumber(value.min)
  && isFiniteNumber(value.max)
  && isObjectiveProfileConfidence(value.confidence)
  && isFiniteNumber(value.lastUpdatedMs)
);

const isObjectiveProfileSample = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.observedAtMs)
  && isFiniteNumber(value.value)
  && isOptional(value.progressDirection, isObjectiveProfileProgressDirection)
  && isOptionalFiniteNumber(value.crediblePowerW)
);

const isObjectiveProfileObservation = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.observedAtMs)
  && isFiniteNumber(value.inputValue)
  && isFiniteNumber(value.kwhPerUnit)
  && isOptional(value.progressDirection, isObjectiveProfileProgressDirection)
  && isOptionalFiniteNumber(value.outdoorTemperatureC)
);

const isSustainableHeatingPowerSample = (value: unknown): value is SustainableHeatingPowerSample => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.endedAtMs)
  && isFiniteNumber(value.averagePowerKw) && value.averagePowerKw > 0
);

function isSustainableHeatingPowerSampleBuffer(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > SUSTAINABLE_HEATING_POWER_SAMPLE_LIMIT) return false;
  let previousEndMs = Number.NEGATIVE_INFINITY;
  for (const sample of value) {
    if (!isSustainableHeatingPowerSample(sample) || sample.endedAtMs <= previousEndMs) return false;
    previousEndMs = sample.endedAtMs;
  }
  return true;
}

const isObjectiveProfileBand = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.lowerInclusive)
  && isFiniteNumber(value.upperExclusive)
  && isFiniteNumber(value.sampleCount)
  && isFiniteNumber(value.mean)
  && isFiniteNumber(value.m2)
  && isObjectiveProfileConfidence(value.confidence)
);

const OBJECTIVE_PROFILE_REQUIRED_FINITE_FIELDS = [
  'updatedAtMs',
  'acceptedSamples',
  'rejectedSamples',
] as const;

const OBJECTIVE_PROFILE_OPTIONAL_FINITE_FIELDS = [
  'pendingEnergyKWh',
  'subIntervalStartMs',
  'subIntervalPowerW',
] as const;

const isObjectiveProfileRejectionTally = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.count) && value.count >= 0
  && isFiniteNumber(value.discardedEnergyKWh) && value.discardedEnergyKWh >= 0
);

const isObjectiveProfileRejections = (value: unknown): boolean => (
  isPlainObjectRecord(value) && Object.values(value).every(isObjectiveProfileRejectionTally)
);

const isDeviceObjectiveProfile = (value: unknown): boolean => {
  if (!isPlainObjectRecord(value)) return false;
  // No `kind` or sample `unit`: a profile records a value and a time, and this
  // layer has no notion of what the value measures. Nor the recovery-window
  // cluster (`recoveryTargetValue` / `recoveryArmedAtMs` /
  // `recoveryNoProgressSamples`), retired with the window itself. A blob
  // persisted before any of them were removed still validates — the extra keys
  // are ignored, not rejected — and the retired keys are then inert: nothing
  // reads them, so a profile that was mid-recovery at upgrade resumes learning
  // at once, guarded by the kWh/unit band instead.
  return OBJECTIVE_PROFILE_REQUIRED_FINITE_FIELDS.every(
      (field) => isFiniteNumber(value[field]),
    )
    && isObjectiveProfileSample(value.lastSample)
    && isOptional(value.kwhPerUnit, isObjectiveProfileStat)
    && isOptional(value.unitPerHour, isObjectiveProfileStat)
    && OBJECTIVE_PROFILE_OPTIONAL_FINITE_FIELDS.every(
      (field) => isOptionalFiniteNumber(value[field]),
    )
    && isOptionalArrayOf(value.samples, isObjectiveProfileObservation)
    && isOptional(value.sustainableHeatingPowerSamples, isSustainableHeatingPowerSampleBuffer)
    && isOptionalArrayOf(value.bands, isObjectiveProfileBand)
    && isOptional(value.baselineMidStep, (flag) => flag === true)
    && isOptional(value.rejections, isObjectiveProfileRejections);
};

const isObjectiveProfileMap = (value: unknown): boolean => (
  isPlainObjectRecord(value) && Object.values(value).every(isDeviceObjectiveProfile)
);

/** Per car, a profile map keyed by charger. */
const isCarObjectiveProfileMap = (value: unknown): boolean => (
  isPlainObjectRecord(value) && Object.values(value).every(isObjectiveProfileMap)
);

const NUMBER_MAP_FIELDS = [
  'buckets',
  'hourlySampleCounts',
  'hourlyBudgets',
  'dailyBudgetCaps',
  'dailyTotals',
  'controlledBuckets',
  'uncontrolledBuckets',
  'exemptBuckets',
  'uncontrolledExemptBuckets',
  'controlledDailyTotals',
  'uncontrolledDailyTotals',
  'exemptDailyTotals',
  'uncontrolledExemptDailyTotals',
  'lastDevicePowerWById',
  'generationBuckets',
  'exportBuckets',
  'generationDailyTotals',
  'exportDailyTotals',
] as const;

const isCapacityQuarter = (value: unknown): value is NonNullable<PowerTrackerState['capacityQuarter']> => (
  isPlainObjectRecord(value)
  && isFiniteNumber(value.startMs)
  && value.startMs >= 0
  && value.startMs % CAPACITY_QUARTER_MS === 0
  && isFiniteNumber(value.energyKWh)
  && value.energyKWh >= 0
  && isFiniteNumber(value.trackedMs)
  && value.trackedMs >= 0
  && value.trackedMs <= CAPACITY_QUARTER_MS
);

const isCapacityQuarterOnSamplingTimeline = (
  value: unknown,
  lastTimestamp: unknown,
): boolean => (
  isCapacityQuarter(value)
  && isFiniteNumber(lastTimestamp)
  && lastTimestamp >= value.startMs
  && lastTimestamp < value.startMs + CAPACITY_QUARTER_MS
  && value.trackedMs <= lastTimestamp - value.startMs
);

const isOptionalCapacityQuarterOnSamplingTimeline = (
  value: unknown,
  lastTimestamp: unknown,
): boolean => value === undefined || isCapacityQuarterOnSamplingTimeline(value, lastTimestamp);

const isCapacityMonthlyPeak = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && typeof value.monthKey === 'string'
  && /^\d{4}-\d{2}$/.test(value.monthKey)
  && isFiniteNumber(value.peakKw)
  && value.peakKw >= 0
);

const isOptionalCapacityMonthlyPeak = (value: unknown): boolean => (
  value === undefined || isCapacityMonthlyPeak(value)
);

const isStampWithin = (value: unknown, fromMs: number, toMs: number): boolean => (
  isFiniteNumber(value) && value >= fromMs && value <= toMs
);

// Absent on a row stored before it was kept (`withHeldReadingAfterRestart`).
const isOptionalReplacedSince = (replacedSinceMs: unknown, sinceMs: number): boolean => (
  replacedSinceMs === undefined || replacedSinceMs === null || isStampWithin(replacedSinceMs, 0, sinceMs)
);

/**
 * A held reading describes the latch it was written with: the same watts and
 * the same sample. A row left behind by a build that sampled without writing
 * it describes a latch that no longer exists, and would otherwise read as
 * contradicted (or frozen) on the first sample it happened to match.
 */
const isHeldReadingOnLatch = (value: unknown, lastPowerW: unknown, lastTimestamp: unknown): boolean => {
  if (!isPlainObjectRecord(value) || !isFiniteNumber(value.sinceMs) || !isFiniteNumber(value.atMs)) return false;
  const { sinceMs, atMs, baseline } = value;
  return isFiniteNumber(value.powerW) && value.powerW === lastPowerW && atMs === lastTimestamp && sinceMs <= atMs
    && isPlainObjectRecord(baseline) && isFiniteNumber(baseline.totalW) && isFiniteNumber(baseline.loadKey)
    && (value.contradictedAtMs === null || isStampWithin(value.contradictedAtMs, sinceMs, atMs))
    && (value.longHoldEndedAtMs === null || isStampWithin(value.longHoldEndedAtMs, 0, atMs))
    && isOptionalReplacedSince(value.replacedSinceMs, sinceMs);
};

const isImportCounterAnchor = (value: unknown): boolean => (
  isPlainObjectRecord(value)
  && typeof value.meterDeviceId === 'string'
  && isFiniteNumber(value.importedKWh) && value.importedKWh >= 0
  && isFiniteNumber(value.observedAtMs)
  && isFiniteNumber(value.bookedSinceKWh) && value.bookedSinceKWh >= 0
  && typeof value.verified === 'boolean'
  && isFiniteNumber(value.pendingStepKWh) && value.pendingStepKWh >= 0
  && isFiniteNumber(value.pendingBookedKWh) && value.pendingBookedKWh >= 0
);

/** The records written beside the sample latch: the open quarter, the month's peak, the held reading, the counter. */
const hasPlausibleLatchRecords = (value: Record<string, unknown>): boolean => (
  isOptionalCapacityQuarterOnSamplingTimeline(value.capacityQuarter, value.lastTimestamp)
  && isOptionalCapacityMonthlyPeak(value.capacityMonthlyPeak)
  && (value.importCounter === undefined || isImportCounterAnchor(value.importCounter))
  && (value.heldReading === undefined || isHeldReadingOnLatch(value.heldReading, value.lastPowerW, value.lastTimestamp))
);

const HOURLY_AVERAGE_MAP_FIELDS = [
  'hourlyAverages',
  'controlledHourlyAverages',
  'uncontrolledHourlyAverages',
  'exemptHourlyAverages',
  'uncontrolledExemptHourlyAverages',
] as const;

const FINITE_NUMBER_FIELDS = [
  'lastGenerationW',
  'lastPowerW',
  'lastControlledPowerW',
  'lastUncontrolledPowerW',
  'lastExemptPowerW',
  'lastUncontrolledExemptPowerW',
  'lastTimestamp',
] as const;

/**
 * Strict whole-shape plausibility for every home's tracker persistence
 * (`lib/power/homeTrackerPersistence.ts`). A rejected persisted blob is
 * classified suspect and left untouched, so rejecting one malformed nested
 * field cannot erase otherwise recoverable accounting.
 */
export function isPlausiblePowerTrackerState(value: unknown): value is PowerTrackerState {
  if (!isPlainObjectRecord(value)) return false;
  return (value.meterIdentity === undefined || isPowerTrackerMeterIdentity(value.meterIdentity))
    && NUMBER_MAP_FIELDS.every((field) => isOptionalNumberMap(value[field]))
    && HOURLY_AVERAGE_MAP_FIELDS.every((field) => isOptionalHourlyAverageMap(value[field]))
    && FINITE_NUMBER_FIELDS.every((field) => isOptionalFiniteNumber(value[field]))
    && hasPlausibleLatchRecords(value)
    && (value.deviceBuckets === undefined || isDeviceBucketMap(value.deviceBuckets))
    && (
      value.unreliablePeriods === undefined
      || (
        Array.isArray(value.unreliablePeriods)
        && value.unreliablePeriods.every(isUnreliablePeriod)
      )
    )
    && hasPlausibleObjectiveProfiles(value);
}

const hasPlausibleObjectiveProfiles = (value: Record<string, unknown>): boolean => (
  (value.objectiveProfiles === undefined || isObjectiveProfileMap(value.objectiveProfiles))
  && (value.carObjectiveProfiles === undefined || isCarObjectiveProfileMap(value.carObjectiveProfiles))
);
