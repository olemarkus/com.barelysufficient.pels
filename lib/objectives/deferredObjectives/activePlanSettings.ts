import { readStoredTaskAllocationContext } from './storedTaskAllocationContext';
import type {
  DeferredObjectiveLiveCompletion,
  DeferredObjectiveActivePlanCommitmentV1,
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanReservationSegmentV1,
  DeferredObjectiveActivePlanRevisionReason,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanStatusV1,
  DeferredObjectiveActivePlanV1,
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveDepartureTail,
  DeferredObjectiveChargingContinuity,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION,
  normalizeDeferredObjectiveActivePlansShape,
} from '../../../packages/shared-domain/src/deferredObjectiveActivePlanShape';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import {
  normalizeDeferredObjectivePreparationOrigin,
} from '../../../packages/shared-domain/src/settings/deferredObjectiveSettings';
import type { DeferredObjectiveSettingsKind } from '../../../packages/contracts/src/deferredObjectiveSettings';

export { DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION };

const VALID_REASONS: ReadonlySet<DeferredObjectiveActivePlanRevisionReason> = new Set([
  'flow_card',
  'prices_arrived',
  'objective_changed',
  'direction_changed',
  'prices_revised',
  // v2.7.3: schedule shifted without a fresher price horizon — daily-budget
  // pressure flipped a bucket, planStatus drifted, source flipped, etc.
  // Distinct from `prices_revised` so the UI label doesn't claim a Nordpool
  // publication event that didn't happen.
  'schedule_revised',
  'rate_refined',
  'device_unavailable',
  'measured_deviation',
  // A Flow toggled a rescue permission, prompting a re-solve under the new limits.
  // Listed here so a persisted revision carrying this reason survives rehydration
  // once the planner chunk starts emitting it (mirrors the `rate_refined` fix —
  // the type union and label maps alone don't gate persistence; this Set does).
  'flow_permission_changed',
]);

const isKwhPerUnitSource = (value: unknown): value is 'learned' | 'bootstrap' | 'exact' | 'configured' => (
  value === 'learned' || value === 'bootstrap' || value === 'exact' || value === 'configured'
);

const isOptionalProgressDirection = (value: unknown): boolean => (
  value === undefined
    || value === 'increasing'
    || value === 'decreasing'
    || value === 'unknown'
);

// `rateMean` is the producer-resolved display rate; the contract allows
// `number | null`. The recorder only ever writes a finite POSITIVE number
// (`resolveRateMean` returns `null` for non-positive / non-finite rates and the
// field is then omitted). Accept `null` so a hand-edited/forward-compat payload
// that explicitly set it null round-trips rather than dropping the whole plan,
// but reject any non-positive number (0 / negative) the same way the recorder
// and the rate label formatter do — a non-positive rate is meaningless and
// would render garbage in the plan-inputs row.
const isOptionalRateMean = (value: unknown): boolean => (
  value === undefined || value === null || (isFiniteNumber(value) && value > 0)
);

// `speedMode` is the producer-resolved presentation enum. Optional for
// backward compatibility; when present require a known member so a tampered
// payload can't smuggle an unknown key that renders `undefined` in the hero
// meta line.
const isOptionalSpeedMode = (value: unknown): boolean => (
  value === undefined || value === 'auto' || value === 'learning'
);

const isDeferredObjectiveLiveCompletion = (raw: unknown): raw is DeferredObjectiveLiveCompletion => {
  if (!raw || typeof raw !== 'object') return false;
  const value = raw as Record<string, unknown>;
  return value.kind === 'unavailable' || value.kind === 'satisfied' || value.kind === 'device_idle'
    || (value.kind === 'unmet'
      && (value.status === 'on_track' || value.status === 'at_risk' || value.status === 'cannot_meet'));
};

export const createEmptyActivePlans = (): DeferredObjectiveActivePlansV2 => ({
  version: DEFERRED_OBJECTIVE_ACTIVE_PLANS_VERSION,
  plansByDeviceId: {},
});

const isFiniteOrNull = (value: unknown): value is number | null => (
  value === null || isFiniteNumber(value)
);

const isObjectiveKind = (value: unknown): value is DeferredObjectiveSettingsKind => (
  value === 'temperature' || value === 'ev_soc' || value === 'energy'
);

// Mirrors `isPlanStatus` in `planHistorySettings.ts`. The persisted revision's
// `planStatus` drives the hero/status chip ("Can't fully meet" / cold-start /
// on-track copy), so a tampered or downgraded payload that smuggled an unknown
// string would surface garbage status text. v2.9 closeout hardening.
const isPlanStatus = (value: unknown): value is DeferredObjectiveActivePlanStatusV1 => (
  value === 'at_risk'
    || value === 'cannot_meet'
    || value === 'invalid'
    || value === 'on_track'
    || value === 'satisfied'
);

const isReason = (value: unknown): value is DeferredObjectiveActivePlanRevisionReason => (
  typeof value === 'string'
  && VALID_REASONS.has(value as DeferredObjectiveActivePlanRevisionReason)
);

const isOptionalFinitePositive = (value: unknown): boolean => (
  value === undefined || (isFiniteNumber(value) && value > 0)
);

const isOptionalAllocationRank = (value: unknown): boolean => (
  value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
);

const isPlanHour = (value: unknown): value is DeferredObjectivePlanInterval => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.startsAtMs)
    && isFiniteNumber(v.endsAtMs) && v.endsAtMs > v.startsAtMs
    && (v.coversFromMs === undefined || (isFiniteNumber(v.coversFromMs)
      && v.coversFromMs >= v.startsAtMs && v.coversFromMs < v.endsAtMs))
    && isFiniteNumber(v.plannedKWh) && v.plannedKWh >= 0
    && isOptionalFinitePositive(v.plannedAdmissionPowerKw);
};

const isReservationSegment = (
  value: unknown,
): value is DeferredObjectiveActivePlanReservationSegmentV1 => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.startMs)
    && isFiniteNumber(v.endMs)
    && v.endMs > v.startMs
    && isFiniteNumber(v.plannedKWh)
    && v.plannedKWh > 0
    && isFiniteNumber(v.plannedAdmissionPowerKw)
    && v.plannedAdmissionPowerKw > 0
    && isOptionalNonEmptyString(v.sourceBucketId);
};

const isOptionalReservationSegments = (value: unknown): boolean => (
  value === undefined || (Array.isArray(value) && value.every(isReservationSegment))
);

const isOptionalNonEmptyString = (value: unknown): boolean => (
  value === undefined || (typeof value === 'string' && value.length > 0)
);

// `energyExpectedKWh` is the mean-based estimate (no variance buffer). Recorder
// only writes a finite number; absence is the byte-stable "expected equals
// planned" shape. Reject negative/non-finite values rather than letting them
// reach the UI's range chip.
const isOptionalFiniteNonNegative = (value: unknown): boolean => (
  value === undefined || (isFiniteNumber(value) && value >= 0)
);

// `floorShortfallCause` is the producer-resolved verdict that routes the hero
// recourse (budget-bound → `Open Budget`, otherwise device-side). Optional for
// backward compatibility with revisions persisted before the field shipped.
// Accept any string here (not just the v2.9 enum values): a forward-compat
// cause string emitted by a future PELS version that the running v2.9.x
// consumer doesn't recognise would otherwise drop the WHOLE persisted plan
// via `.filter(isActivePlan)`, taking the revision history (`original`) with
// it. The consumer in `deadlinePlan.ts` already falls back gracefully on
// unknown values (it only branches on the `'budget'` literal and treats
// anything else as device-side recourse), so a string-typed unknown lands
// safely. Still reject non-string garbage (numbers, null, objects) so a
// genuinely tampered payload that smuggled e.g. `cause: 42` doesn't survive
// rehydration. Matches the contract type
// `DeferredObjectiveActivePlanFloorShortfallCause` for known values and
// degrades to "unknown but recognisable" for forward-compat strings.
const isOptionalFloorShortfallCause = (value: unknown): boolean => (
  value === undefined || typeof value === 'string'
);

// v2.9 hardening: `energyNeededKWh` and `planStatus` are required on every
// revision the recorder writes (see `buildRevision` in `activePlanRecorder.ts`),
// but the previous validator never checked them — a tampered or downgraded
// payload could carry an unknown status string or NaN energy figure all the
// way to the hero/status chip. `energyExpectedKWh` and `floorShortfallCause`
// are optional but must round-trip cleanly when the recorder did persist them.
// Split out of `isRevision` so the top-level guard stays under the
// cyclomatic-complexity cap.
const hasValidRevisionEnergyFields = (v: Record<string, unknown>): boolean => (
  isFiniteNumber(v.energyNeededKWh)
    && isPlanStatus(v.planStatus)
    && isOptionalFiniteNonNegative(v.energyExpectedKWh)
    && isOptionalFloorShortfallCause(v.floorShortfallCause)
    // Stamped only when true, so absence is the ordinary shape. `false` is accepted
    // as equivalent to absence rather than rejected: a rejected field drops the
    // WHOLE plan via `.filter(isActivePlan)`, taking the revision history with it,
    // and a future build that writes the flag explicitly must not cost a
    // downgrading user their history. Only a non-boolean is a tampered payload.
    && (v.budgetContributedToShortfall === undefined || typeof v.budgetContributedToShortfall === 'boolean')
);

// `kwhPerUnitSource` is optional for backward compatibility with revisions
// persisted before the bootstrap rate fallback shipped. Allow absence, but
// if present require a known value rather than silently keeping garbage.
// `planningSpeedKw` + `estimatedDurationText` are the per-revision duration
// snapshot, optional for backward compatibility.
//
// `speedMode` / `rateMean` are the producer-resolved flat display fields. The
// recorder (`buildRevision`) only ever writes them alongside `kwhPerUnitSource`
// — both are gated on `source !== null`, and `resolveRateMean` returns `null`
// (so the field is omitted) whenever the source short-circuited. Enforce that
// invariant here: a payload carrying `speedMode` or `rateMean` WITHOUT
// `kwhPerUnitSource` was never produced by this app and is treated as tampered.
// This keeps the persisted shape and the UI fallback in
// `resolveDisplayRateAndSpeedMode` consistent (legacy revisions carry neither
// field and fall back to the live profile; revisions that carry the flat fields
// always carry the source they were resolved from).
const hasValidRevisionDurationFields = (v: Record<string, unknown>): boolean => {
  if (v.kwhPerUnitSource === undefined
    && (v.speedMode !== undefined || v.rateMean !== undefined)) return false;
  return (v.kwhPerUnitSource === undefined || isKwhPerUnitSource(v.kwhPerUnitSource))
    && isOptionalFinitePositive(v.planningSpeedKw)
    && isOptionalFinitePositive(v.learnedHeatingDeliveryKw)
    && isOptionalNonEmptyString(v.estimatedDurationText)
    && isOptionalRateMean(v.rateMean)
    && isOptionalSpeedMode(v.speedMode);
};

const isOptionalLowerPriorityContext = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.revision) && isFiniteNumber(v.revisedAtMs);
};

const isRevision = (value: unknown): value is DeferredObjectiveActivePlanRevisionV1 => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.revision)
    && isFiniteNumber(v.revisedAtMs)
    && isFiniteOrNull(v.computedFromPricesUpTo)
    && isReason(v.reason)
    && isOptionalProgressDirection(v.progressDirection)
    && hasValidRevisionSchedule(v)
    && isOptionalAllocationRank(v.allocationRank)
    && isOptionalNonEmptyString(v.allocationContextSignature)
    && isOptionalLowerPriorityContext(v.lowerPriorityContext)
    && hasValidRevisionEnergyFields(v)
    && hasValidRevisionDurationFields(v);
};

const hasValidRevisionSchedule = (v: Record<string, unknown>): boolean => (
  Array.isArray(v.hours) && v.hours.every(isPlanHour)
  && isOptionalPartialPriceSchedule(v.partialPriceSchedule)
  && isOptionalReservationSegments(v.reservationSegments)
);

const isOptionalPartialPriceSchedule = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || !('fallbackWindows' in value)) return false;
  const fallbackStartsAtMs = 'fallbackStartsAtMs' in value ? value.fallbackStartsAtMs : undefined;
  return Array.isArray(value.fallbackWindows) && value.fallbackWindows.every(isPlanHour)
    && (fallbackStartsAtMs === undefined || isFiniteNumber(fallbackStartsAtMs));
};

const isProvenanceConfidence = (value: unknown): value is 'low' | 'medium' | 'high' | null => (
  value === null || value === 'low' || value === 'medium' || value === 'high'
);

const isKwhPerUnitProvenance = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isKwhPerUnitSource(v.source)
    && (v.kWhPerUnit === null || isFiniteNumber(v.kWhPerUnit))
    && isFiniteNumber(v.acceptedSamples)
    && isProvenanceConfidence(v.confidence)
    // `displayConfidence` is the band-aware aggregate driving the smart-task
    // chip; optional for backward compatibility with provenance snapshots
    // persisted before it shipped. When present must be a known band (or
    // `null` for bootstrap plans) — anything else means the payload was
    // tampered and the chip would render garbage.
    && (v.displayConfidence === undefined || isProvenanceConfidence(v.displayConfidence))
    && (v.lastAcceptedAtMs === null || isFiniteNumber(v.lastAcceptedAtMs));
};

const isRevisionOrNull = (value: unknown): value is DeferredObjectiveActivePlanRevisionV1 | null => (
  value === null || isRevision(value)
);

// `history` is optional for backward compatibility (legacy persisted plans
// don't carry it). When present must be an array of valid revisions — a
// tampered or downgraded payload that smuggles non-revision entries would
// otherwise leak into the UI's revision-log render. The recorder caps the
// array at `MAX_HISTORY_REVISIONS` on write; this validator only checks
// shape, not length, so a future cap change doesn't break load.
const isOptionalRevisionHistory = (
  value: unknown,
): value is DeferredObjectiveActivePlanRevisionV1[] | undefined => (
  value === undefined || (Array.isArray(value) && value.every(isRevision))
);

const isCommitment = (value: unknown): value is DeferredObjectiveActivePlanCommitmentV1 | undefined => {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.committedAtMs)
    && Array.isArray(v.hours)
    && v.hours.every(isPlanHour);
};

const hasCoherentCommitmentState = (v: Record<string, unknown>): boolean => (
  v.commitment === undefined || v.latest !== null
);

// Identity-and-target fields the persisted plan must carry verbatim. Split
// out so `isActivePlan` keeps its complexity score below the codebase ceiling
// — the optional-snapshot / revision / provenance checks all live in their
// own helpers so the top-level guard stays readable.
const hasValidPlanIdentity = (v: Record<string, unknown>): boolean => (
  typeof v.deviceId === 'string'
    && (v.deviceName === null || typeof v.deviceName === 'string')
    && isObjectiveKind(v.objectiveKind)
    && isFiniteNumber(v.deadlineAtMs)
    && isFiniteNumber(v.startedAtMs)
    && typeof v.pending === 'boolean'
    && typeof v.objectiveSignature === 'string'
);

// Plan-level duration snapshot (`initialPlanningSpeedKw` +
// `initialEstimatedDurationText`) is optional for backward compatibility with
// plans persisted before the snapshot shipped. Validates both fields together
// so a corrupt half-snapshot doesn't slip into typed downstream code.
const hasValidPlanLevelDurationSnapshot = (v: Record<string, unknown>): boolean => (
  isOptionalFinitePositive(v.initialPlanningSpeedKw)
    && isOptionalNonEmptyString(v.initialEstimatedDurationText)
    // Committed learned-rate baseline for measured_deviation. Optional and
    // positive, same backward-compat treatment as the duration snapshot.
    && isOptionalFinitePositive(v.initialKwhPerUnit)
);

const isOptionalCarChargeLimit = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return isFiniteNumber(v.limitValue) && typeof v.reached === 'boolean';
};

// A plan as stored. One saved before `targetValue` carries its target in its
// kind's own column instead — `targetTemperatureC` for a temperature task,
// `targetPercent` for an EV task, the other `null` — which
// `normalizeDeferredObjectiveActivePlans` moves to `targetValue` once.
// The guard does not check the three target fields; `readStoredTargetValue`
// reads them from the raw record, so they stay `unknown` here.
type StoredActivePlan = Omit<
  DeferredObjectiveActivePlanV1, 'targetValue' | 'liveCompletion' | 'preparation' | 'departureTail'
> & {
  liveCompletion?: DeferredObjectiveActivePlanV1['liveCompletion'];
  targetValue?: unknown;
  targetTemperatureC?: unknown;
  targetPercent?: unknown;
  preparation?: unknown;
  departureTail?: unknown;
};

const readStoredTargetValue = (v: Record<string, unknown>): number | undefined => {
  if (isFiniteNumber(v.targetValue)) return v.targetValue;
  const legacy = v.objectiveKind === 'temperature' ? v.targetTemperatureC : v.targetPercent;
  return v.objectiveKind !== 'energy' && isFiniteNumber(legacy) ? legacy : undefined;
};

const isOptionalPricePausePreviousStatus = (value: unknown): boolean => (
  value === undefined || value === null || value === 'device_idle' || isPlanStatus(value)
);

const hasValidDepartureTail = (plan: Record<string, unknown>): boolean => {
  const tail = plan.departureTail;
  if (tail === undefined) return true;
  if (plan.objectiveKind !== 'ev_soc' || !tail || typeof tail !== 'object') return false;
  const value = tail as Record<string, unknown>;
  return value.kind === 'fallback' || ((value.kind === 'scheduled' || value.kind === 'lost')
    && isFiniteNumber(value.startsAtMs) && isFiniteNumber(plan.deadlineAtMs)
    && value.startsAtMs < plan.deadlineAtMs && value.startsAtMs >= 0
    && isFiniteNumber(value.targetBeforePercent) && value.targetBeforePercent >= 0 && value.targetBeforePercent < 100);
};

const isActivePlan = (value: unknown): value is StoredActivePlan => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return hasValidPlanIdentity(v)
    && (v.liveCompletion === undefined || isDeferredObjectiveLiveCompletion(v.liveCompletion))
    && isOptionalPricePausePreviousStatus(v.pricePausePreviousStatus)
    && isOptionalCarChargeLimit(v.carChargeLimit)
    && isRevisionOrNull(v.original)
    && isRevisionOrNull(v.latest)
    && isKwhPerUnitProvenance(v.kwhPerUnitProvenance)
    && hasValidPlanLevelDurationSnapshot(v)
    && isCommitment(v.commitment)
    && hasCoherentCommitmentState(v)
    && isOptionalRevisionHistory(v.history);
};

// `devicePriority` left the revision contract once ordering moved to the live
// mode catalog. A revision persisted by an older build still carries it, and the
// recorder resubmits whatever it loaded on the next dirty flush — so an
// unvalidated legacy value (`Infinity`, `null`, an object) would ride back out
// to the settings store on every write. Drop the key here instead: the plan is
// still accepted (losing a live commitment over an unread field would be the
// worse outcome), it just arrives without the retired baggage.
//
// Deliberately NOT a general unknown-key strip: a field this build does not
// recognise may be a FORWARD-compat one a newer build wrote, and those must
// round-trip intact.
const stripRetiredRevisionFields = (
  revision: DeferredObjectiveActivePlanRevisionV1,
): DeferredObjectiveActivePlanRevisionV1 => {
  if (!Object.prototype.hasOwnProperty.call(revision, 'devicePriority')) return revision;
  const { devicePriority: _retired, ...rest } = revision as DeferredObjectiveActivePlanRevisionV1
    & { devicePriority?: unknown };
  void _retired;
  return rest;
};

// `objective_delivery_restricted` was written by v3.9.3 whenever PELS's own
// capacity, budget or priority limiting held a task's device back. Those
// decisions no longer change a task's status, and nothing writes the code.
// `objective_device_left_off` was written while "Leave off until turned on
// again" held a task's device; a booked hour now ends that hold, so it is no
// risk to the task.
// Dropped here, like `devicePriority` above, so a stored plan keeps its
// commitment while the retired code never reaches a resolver and is not
// written back; the next diagnostic sets whatever live code applies.
const RETIRED_DIAGNOSTIC_REASON_CODES: ReadonlySet<string> = new Set([
  'objective_delivery_restricted',
  'objective_device_left_off',
]);
const stripRetiredDiagnosticReasonCode = <T extends { diagnosticReasonCode?: unknown }>(plan: T): T => {
  if (typeof plan.diagnosticReasonCode !== 'string'
    || !RETIRED_DIAGNOSTIC_REASON_CODES.has(plan.diagnosticReasonCode)) return plan;
  const { diagnosticReasonCode: _retired, ...rest } = plan;
  void _retired;
  return rest as T;
};

// A plan with no readable target has nothing to plan toward: dropped like any
// other malformed plan.
const normalizeChargingIntervals = (hours: DeferredObjectivePlanInterval[]): DeferredObjectivePlanInterval[] => (
  hours.map((hour) => {
    if (hour.keepCharging === true || !Object.hasOwn(hour, 'keepCharging')) return hour;
    const { keepCharging: _rejected, ...accepted } = hour;
    void _rejected;
    return accepted;
  })
);

const isChargingContinuity = (value: unknown): value is DeferredObjectiveChargingContinuity => (
  isUnknownRecord(value)
    && isFiniteNumber(value.breaksAvoided) && Number.isSafeInteger(value.breaksAvoided) && value.breaksAvoided > 0
    && isFiniteNumber(value.extraCost) && typeof value.priceUnit === 'string'
);

function normalizeRevision(stored: DeferredObjectiveActivePlanRevisionV1): DeferredObjectiveActivePlanRevisionV1 {
  const { chargingContinuity, allocationContext: rawContext, allocationContextSignature, ...revision } = stored;
  const allocationContext = readStoredTaskAllocationContext(
    rawContext === undefined ? allocationContextSignature : rawContext,
  );
  return {
    ...revision,
    hours: normalizeChargingIntervals(revision.hours),
    ...(isChargingContinuity(chargingContinuity) ? { chargingContinuity } : {}),
    ...(allocationContext ? { allocationContext } : {}),
  };
}

function resolveLoadedDepartureTail(
  plan: StoredActivePlan, rawDepartureTail: unknown,
): DeferredObjectiveDepartureTail | undefined {
  // Malformed optional data must neither discard the valid ordinary
  // commitment nor re-arm a terminal promise after restart.
  if (rawDepartureTail === undefined || plan.objectiveKind !== 'ev_soc') return undefined;
  if (hasValidDepartureTail(plan)) return rawDepartureTail as DeferredObjectiveDepartureTail;
  return { kind: 'fallback' };
}

const toLoadedPlan = (plan: StoredActivePlan): DeferredObjectiveActivePlanV1 | undefined => {
  const { authority: _untrusted, targetTemperatureC: _legacyC, targetPercent: _legacyPercent,
    preparation: rawPreparation,
    departureTail: rawDepartureTail, ...current } = plan as StoredActivePlan & { authority?: unknown };
  const departureTail = resolveLoadedDepartureTail(plan, rawDepartureTail);
  const targetValue = readStoredTargetValue(plan);
  if (targetValue === undefined) return undefined;
  const preparation = normalizeDeferredObjectivePreparationOrigin(rawPreparation);
  if (rawPreparation !== undefined && (!preparation || plan.objectiveKind !== 'temperature'
    || preparation.atMs !== plan.deadlineAtMs)) return undefined;
  return {
    ...stripRetiredDiagnosticReasonCode(current),
    ...(preparation ? { preparation } : {}),
    ...(departureTail ? { departureTail } : {}),
    // The permitted-idle window cannot be verified across app downtime.
    liveCompletion: plan.liveCompletion?.kind === 'device_idle'
      ? { kind: 'unmet', status: 'at_risk' }
      : plan.liveCompletion ?? { kind: 'unavailable' },
    targetValue,
    original: plan.original === null ? null : normalizeRevision(plan.original),
    latest: plan.latest === null ? null : normalizeRevision(stripRetiredRevisionFields(plan.latest)),
    ...(plan.commitment ? { commitment: {
      ...plan.commitment, hours: normalizeChargingIntervals(plan.commitment.hours),
    } } : {}),
    ...(plan.history ? { history: plan.history.map((revision) => (
      normalizeRevision(stripRetiredRevisionFields(revision))
    )) } : {}),
  };
};

export const normalizeDeferredObjectiveActivePlans = (
  raw: unknown,
): DeferredObjectiveActivePlansV2 => {
  const normalized = normalizeDeferredObjectiveActivePlansShape(raw, {
    isValidPlan: isActivePlan,
    empty: createEmptyActivePlans,
  });
  const stored: Record<string, StoredActivePlan> = normalized.plansByDeviceId;
  return {
    ...normalized,
    plansByDeviceId: Object.fromEntries(Object.entries(stored).flatMap(([deviceId, plan]) => {
      const loaded = toLoadedPlan(plan);
      return loaded === undefined ? [] : [[deviceId, loaded] as const];
    })),
  };
};
