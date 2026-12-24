/**
 * The plan payload's shape guard, in a leaf module of its own so BOTH the
 * surface that renders a plan (`planRedesign.ts`) and the adapters that read
 * one (`overviewPlanRead.ts`) can resolve an untrusted payload before it
 * travels inward. It cannot live with the renderer: `planRedesign.ts` imports
 * the reader, so the reader importing it back would be a cycle.
 *
 * `null` means "this value is not a plan" — never "no plan committed". Callers
 * own that distinction: the realtime handler drops a malformed push, and the
 * scoped reader classifies a malformed payload as `unavailable`.
 */
import { isOperatingModeGeneration } from './homesEnvelope.ts';
import type { PlanDeviceSnapshot, PlanSnapshot } from './planTypes.ts';
import { isCapacityPeriodMinutes } from '../../../shared-domain/src/settings/capacityPeriod.ts';
import { isFiniteNumber } from '../../../shared-domain/src/numberGuards.ts';
import { isGridImportCeiling } from './capacityScalarsRead.ts';


const STATUS_KINDS: ReadonlySet<unknown> = new Set([
  'active', 'idle', 'held', 'resuming', 'off', 'manual', 'unavailable',
]);
const STATUS_TONES: ReadonlySet<unknown> = new Set(['active', 'idle', 'held', 'resuming', 'neutral', 'warning']);
const isNullableText = (value: unknown): boolean => value === null || typeof value === 'string';
const isCountdown = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const timer = value as Record<string, unknown>;
  if (!isFiniteNumber(timer.endsAtMs) || !isFiniteNumber(timer.totalSec) || timer.totalSec < 0) return false;
  if (timer.kind === 'beside_text') return true;
  return timer.kind === 'in_text' && typeof timer.prefix === 'string' && typeof timer.suffix === 'string';
};

const isOptionalOffer = (value: unknown): boolean => value === undefined || value === true;

const CHECK_STATES = new Set<unknown>(['met', 'waiting', 'not_checked', 'unverified']);
const isChargingStartChecks = (value: unknown): boolean => value === undefined || (
  Array.isArray(value) && value.length > 0 && value.every((item: unknown) => {
    if (!item || typeof item !== 'object') return false;
    const check = item as Record<string, unknown>;
    return typeof check.label === 'string' && CHECK_STATES.has(check.state)
      && (check.detail === undefined || typeof check.detail === 'string');
  })
);

const isStatusReason = (value: unknown): boolean => {
  if (value === null) return true;
  if (!value || typeof value !== 'object') return false;
  const reason = value as Record<string, unknown>;
  return typeof reason.text === 'string'
    && (reason.tone === undefined || reason.tone === 'neutral' || reason.tone === 'warning')
    && (reason.detail === undefined || typeof reason.detail === 'string')
    && isOptionalOffer(reason.offersPhaseSetting)
    && isOptionalOffer(reason.offersHomeyEnergySetup)
    && isOptionalOffer(reason.offersCarConfirmation)
    && isOptionalOffer(reason.offersProblemReport)
    && isCountdown(reason.countdown);
};

const isStatusRail = (value: unknown): boolean => {
  if (value === null) return true;
  if (!value || typeof value !== 'object') return false;
  const rail = value as Record<string, unknown>;
  if (!Array.isArray(rail.labels) || !rail.labels.every((label: unknown) => typeof label === 'string')) return false;
  return rail.activeIndex === null || (isFiniteNumber(rail.activeIndex) && Number.isInteger(rail.activeIndex)
    && rail.activeIndex >= 0 && rail.activeIndex < rail.labels.length);
};

const isStatusReading = (value: unknown): boolean => {
  if (value === null) return true;
  if (!value || typeof value !== 'object') return false;
  const reading = value as Record<string, unknown>;
  if (reading.kind === 'battery') return isFiniteNumber(reading.percent);
  return reading.kind === 'temperature' && isFiniteNumber(reading.currentC) && isFiniteNumber(reading.targetC);
};

// Keyed by the contract's union, so a hold cause added there cannot be left out here.
const HOLD_CAUSE_KEYS = {
  smart_task: true, smart_task_done: true, daily_budget: true, solar_surplus: true, resume_wait: true,
} satisfies Record<NonNullable<PlanDeviceSnapshot['status']['holdCause']>, true>;
const HOLD_CAUSES = new Set<unknown>([null, ...Object.keys(HOLD_CAUSE_KEYS)]);
const isStatus = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  const status = value as Record<string, unknown>;
  return ['binary', 'temperature', 'stepped'].includes(status.cardKind as string)
    && STATUS_KINDS.has(status.kind) && STATUS_TONES.has(status.tone)
    && typeof status.label === 'string' && isNullableText(status.powerText) && isNullableText(status.factText)
    && ['live', 'expected', 'reported', 'before_switch_off'].includes(status.powerVariant as string)
    && ['limited', 'wouldLimit', 'canEaseOff', 'controlOffDrawing'].every((key) => typeof status[key] === 'boolean')
    && HOLD_CAUSES.has(status.holdCause)
    && isOptionalOffer(status.powerLimitingNeedsReading)
    && isStatusReason(status.reason) && isStatusRail(status.rail) && isStatusReading(status.reading);
};

const isValidPriceOnlyJob = (value: unknown): boolean => (
  value === undefined || value === 'temperature' || value === 'task' || value === 'solar'
);

const isPlanDeviceSnapshot = (value: unknown): value is PlanDeviceSnapshot => (
  Boolean(value)
  && typeof value === 'object'
  && typeof (value as { id?: unknown }).id === 'string'
  && typeof (value as { name?: unknown }).name === 'string'
  && typeof (value as { controllable?: unknown }).controllable === 'boolean'
  && typeof (value as { available?: unknown }).available === 'boolean'
  // Required on the wire: the EV card lines read it straight, and a missing one
  // would render a charger as a plain device rather than fail.
  && typeof (value as { isEvCharger?: unknown }).isEvCharger === 'boolean'
  && isStatus((value as { status?: unknown }).status)
);

// Never forward retired state inputs, even if a producer accidentally spreads them.
const RETIRED_STATE_KEYS = [
  'currentState', 'plannedState', 'reason', 'stateKind', 'stateTone', 'temperature', 'steppedLoad',
  'binaryCommandPending', 'pendingTargetCommand', 'shedAction', 'shedTemperature',
  'evChargingState', 'carChargingState', 'idleClassification', 'surplusAbsorbActive',
  'binaryControllable', 'reportedStepId', 'selectedStepId', 'desiredStepId', 'targetStepId',
  'steppedLoadProfile', 'execution', 'expectedPowerKw',
] as const;

const needsFacetSanitizing = (device: PlanDeviceSnapshot): boolean => (
  !isValidPriceOnlyJob(device.priceOnlyJob) || !isChargingStartChecks(device.status.reason?.chargingStartChecks)
  || RETIRED_STATE_KEYS.some((key) => key in device)
);

const withValidatedFacets = (device: PlanDeviceSnapshot): PlanDeviceSnapshot => {
  const { reason } = device.status;
  const hasInvalidChecks = reason !== null && !isChargingStartChecks(reason.chargingStartChecks);
  if (!needsFacetSanitizing(device)) return device;
  const sanitized: Record<string, unknown> = { ...device };
  for (const key of RETIRED_STATE_KEYS) delete sanitized[key];
  if (!isValidPriceOnlyJob(device.priceOnlyJob)) delete sanitized.priceOnlyJob;
  if (hasInvalidChecks) {
    const sanitizedReason = { ...reason };
    delete sanitizedReason.chargingStartChecks;
    sanitized.status = { ...device.status, reason: sanitizedReason };
  }
  return sanitized as PlanDeviceSnapshot;
};

// The meta is now REQUIRED almost throughout, and the hero reads it without
// hedging — `formatKw(meta.hardCapLimitKw)` calls `.toFixed()` straight on it.
// That is the point of requiring it, but it only holds if something upstream
// guarantees the shape, and this seam is the only thing between the API
// transport and those reads. Before this check, a meta missing one number
// crashed the hero instead of degrading it.
//
// Rejecting the WHOLE payload, not repairing the meta: unlike a device facet,
// there is no useful hero to draw from a partial meta, and `parsePlanSnapshot`
// already answers `null` for a malformed device list. Callers handle it — the
// realtime handler drops the push and logs, the scoped reader reports
// `unavailable`.
const REQUIRED_META_NUMBERS = [
  'hardCapLimitKw', 'configuredHardCapLimitKw',
  'usedKWh', 'hourBudgetKWh', 'minutesRemaining',
  // The meter total and its stamp: always numbers — a snapshot exists only
  // behind the measurement gate, so its cycle always carried a reading.
  'totalKw', 'lastPowerUpdateMs',
] as const;

// Present exactly when `powerIsMeasured` is true: the figures derived from
// the total. An unmeasured meta carries none of them, and the hero draws
// nothing computed from it — so the seam requires the discriminant itself
// and, behind it, the numbers only on the measured variant.
const MEASURED_META_NUMBERS = ['controlledKw', 'uncontrolledKw'] as const;

// Present exactly when `powerIsMeasured` is false: what the silent-meter pass
// did, which picks the no-readings banner's consequence line.
const SILENT_METER_DIRECTIVES: ReadonlySet<unknown> = new Set(['shed', 'hold']);

// Required, but `null` is a real value: no daily-budget axis (the pace pair).
const REQUIRED_META_NULLABLE_NUMBERS = [
  'budgetPaceKw', 'projectedExemptKw', 'softLimitKw', 'capacitySoftLimitKw', 'gridImportTargetKw',
] as const;

const SOFT_LIMIT_SOURCES: ReadonlySet<unknown> = new Set(['capacity', 'daily', 'grid', null]);
const HARD_CAP_SOURCES: ReadonlySet<unknown> = new Set(['configured', 'month_peak']);
const isValidPlanMeta = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  if (meta.operatingMode === 'price_only') {
    return meta.powerIsMeasured === false && isOperatingModeGeneration(meta.generation);
  }
  if (meta.operatingMode === undefined) return isValidMeteredMeta(meta);
  return meta.operatingMode === 'metered' && isOperatingModeGeneration(meta.generation) && isValidMeteredMeta(meta);
};
const isValidMeteredMeta = (meta: Record<string, unknown>): boolean => {
  return REQUIRED_META_NUMBERS.every((key) => isFiniteNumber(meta[key]))
    && REQUIRED_META_NULLABLE_NUMBERS.every(
      (key) => meta[key] === null || isFiniteNumber(meta[key]),
    )
    && isGridImportCeiling(meta.gridImportCeiling)
    && SOFT_LIMIT_SOURCES.has(meta.softLimitSource)
    && HARD_CAP_SOURCES.has(meta.hardCapSource)
    && ((meta.softLimitKw === null) === (meta.softLimitSource === null))
    && isCapacityPeriodMinutes(meta.capacityPeriodMinutes)
    && typeof meta.capacityPeriodCoverageComplete === 'boolean'
    && typeof meta.powerIsMeasured === 'boolean'
    && (meta.powerIsMeasured
      ? MEASURED_META_NUMBERS.every((key) => isFiniteNumber(meta[key]))
      : SILENT_METER_DIRECTIVES.has(meta.silentMeterDirective));
};

const isDeviceIdList = (value: unknown): value is string[] => (
  Array.isArray(value) && value.every((deviceId) => typeof deviceId === 'string')
);

export const parsePlanSnapshot = (value: unknown): PlanSnapshot | null => {
  if (!value || typeof value !== 'object') return null;
  const meta = (value as { meta?: unknown }).meta;
  if (meta !== undefined && !isValidPlanMeta(meta)) return null;
  // The rescue gate is an affordance no figure rests on, so like a device's
  // optional facets, a missing or malformed list offers no rescue rather than
  // discarding the plan.
  const plan: PlanSnapshot = isDeviceIdList((value as { rescuableDeviceIds?: unknown }).rescuableDeviceIds)
    ? value as PlanSnapshot
    : { ...(value as PlanSnapshot), rescuableDeviceIds: [] };
  const devices = (value as { devices?: unknown }).devices;
  if (devices === undefined) return plan;
  if (!Array.isArray(devices) || !devices.every(isPlanDeviceSnapshot)) {
    return null;
  }
  // Identity-preserving on the clean path: consumers (and the byte-identical
  // Main-scope read) rely on an untouched payload passing through as-is; a
  // copy exists only to carry a sanitized device list.
  if (!devices.some(needsFacetSanitizing)) return plan;
  return {
    ...plan,
    devices: devices.map(withValidatedFacets),
  };
};
