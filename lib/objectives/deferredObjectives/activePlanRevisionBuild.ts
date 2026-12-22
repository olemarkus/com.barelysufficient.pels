/**
 * Construction of the active-plan record and its revisions from a cycle's
 * diagnostic: pending records (seeded or diagnostic-derived), the revision a
 * settle writes, the commitment it carries forward and the bounded revision
 * history. Every function is a stateless transform over a diagnostic or a
 * persisted record; the recorder decides when one runs.
 */
import { allocatedTaskPlan, plannedTaskPlan } from './taskEvaluation';
import type { DeferredObjectiveHorizonPlan } from './types';
import type {
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanReservationSegmentV1,
  DeferredObjectiveActivePlanPendingReason,
  DeferredObjectiveActivePlanRevisionReason,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
  DeferredObjectivePartialPriceSchedule,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  formatEstimatedDuration,
} from './activePlanDuration';
import {
  refreshActivePlanLiveFacts, resolveCarChargeLimitOverlay, resolveDiagnosticReasonCode, resolveLiveCompletion,
} from './activePlanDiagnosticReason';
import { revisionShortfall } from './floorShortfallCause';
import {
  resolveHorizonPriceWatermark,
  resolvePersistedPricesUpTo,
} from './replanReason';
import type { ActivePlanObservation } from './diagnosticTypes';
import { buildReservationSegmentsFromHorizonPlan } from './activePlanSchedule';
import { actionSegments } from './deviceCommitment';
import { roundKWh } from './activePlanMath';
import { buildObjectiveSignature } from './activePlanSignature';
import type {
  DeferredObjectivePreparationOrigin,
  DeferredObjectiveRescuePermissions,
  DeferredObjectiveSettingsKind,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isTaskSatisfied } from './taskCompletion';

// Settled Flow status follows operational completion. A forecast below allocation
// precision may need no booking while the requested obligation remains unmet.
export const reportedPlanStatus = (
  diag: ActivePlanObservation,
  horizonPlan: DeferredObjectiveHorizonPlan,
): DeferredObjectiveActivePlanRevisionV1['planStatus'] => {
  if (isTaskSatisfied(diag.evaluation.completion)) return 'satisfied';
  return horizonPlan.status === 'satisfied' ? 'on_track' : horizonPlan.status;
};

export type ActivePlanFlowCardSeed = {
  historyRunId?: string;
  deviceId: string;
  deviceName: string | null;
  objectiveKind: DeferredObjectiveSettingsKind;
  targetValue: number;
  deadlineAtMs: number;
  enforcement: 'soft' | 'hard';
  rescue?: DeferredObjectiveRescuePermissions;
  preparation?: DeferredObjectivePreparationOrigin;
  departureMode?: import('../../../packages/contracts/src/deferredObjectiveSettings').EvDepartureMode;
};

export const buildSignatureFromDiagnostic = (diag: ActivePlanObservation): string => (
  buildObjectiveSignature({
    objectiveKind: diag.objectiveKind,
    targetValue: diag.evaluation.requestedTarget,
    deadlineAtMs: diag.evaluation.deadlineAtMs,
    enforcement: diag.enforcement,
    progressDirection: diag.progressDirection,
    rescue: diag.rescue,
    preparation: diag.preparation,
    departureMode: diag.departureMode,
  })
);

// Seeded from a flow-card / settings edit, before any diagnostic exists. The
// reason must still be stated: leaving it absent let every consumer's local
// default speak for it, and the settings hero and widget both defaulted to
// `awaiting_horizon_plan` — so a task created with tomorrow's prices already in
// hand announced "Waiting for tomorrow's prices" (prod 2026-07-26). The first
// lifecycle tick replaces this with the diagnostic-derived reason.
export const createPlanFromSeed = (seed: ActivePlanFlowCardSeed, nowMs: number): DeferredObjectiveActivePlanV1 => ({
  liveCompletion: { kind: 'unavailable' },
  deviceId: seed.deviceId,
  deviceName: seed.deviceName,
  objectiveKind: seed.objectiveKind,
  ...(seed.preparation ? { preparation: seed.preparation } : {}),
  targetValue: seed.targetValue,
  deadlineAtMs: seed.deadlineAtMs,
  startedAtMs: nowMs,
  pending: true,
  pendingReason: 'not_yet_planned',
  objectiveSignature: buildObjectiveSignature({
    objectiveKind: seed.objectiveKind,
    targetValue: seed.targetValue,
    deadlineAtMs: seed.deadlineAtMs,
    enforcement: seed.enforcement,
    // Flow creation precedes the first observer read. The record is pending and
    // this placeholder is replaced before it can become a committed plan.
    progressDirection: 'unknown',
    rescue: seed.rescue,
    preparation: seed.preparation,
    departureMode: seed.departureMode,
  }),
  original: null,
  latest: null,
});

// Diagnostic reason codes that indicate the device-data side of the diagnostic
// failed before a horizon plan could be built. The pending hero needs to say "waiting for a
// reading from the device", not "waiting for prices" — see the comment in `ensurePendingRecord`.
const DEVICE_DATA_REASON_CODES: ReadonlySet<string> = new Set([
  'objective_invalid_deadline',
  'objective_missing_charge_rate',
  'objective_missing_device',
  'objective_missing_temperature',
  'objective_progress_stale',
]);

// For thermal objectives, `objective_missing_charge_rate` means the planner has the kWh/°C
// (learned or bootstrap) but no executable step yet — typically because `planningPowerKw`
// has not been calibrated from observed power. That is the same "still learning the energy
// profile" state as `objective_missing_capacity`, and the "Learning energy use" hero copy
// describes it correctly. EVs keep the generic `device_data_missing` mapping because for
// them `objective_missing_charge_rate` really is a missing reading from the charger.
const THERMAL_LEARNING_CAPACITY_REASON_CODES: ReadonlySet<string> = new Set([
  'objective_missing_capacity',
  'objective_missing_charge_rate',
]);

/** Keep already committed lower plans compatible with changes made around their reservations. */
export const preserveLowerPriorityContext = (
  diagnostic: ActivePlanObservation,
  revision: DeferredObjectiveActivePlanRevisionV1,
  latest: DeferredObjectiveActivePlanRevisionV1,
): DeferredObjectiveActivePlanRevisionV1 => {
  if (!diagnostic.releasesIdleBookings && !diagnostic.restoresIdleBookings) return revision;
  return {
    ...revision,
    lowerPriorityContext: latest.lowerPriorityContext ?? { revision: latest.revision, revisedAtMs: latest.revisedAtMs },
  };
};

/** Refresh the public live facts while preserving the settled revision. */
export const withDiagnosticOverlay = (
  current: DeferredObjectiveActivePlanV1,
  diag: ActivePlanObservation,
): DeferredObjectiveActivePlanV1 => refreshActivePlanLiveFacts(current, diag);

/** Fill a display field on a compatible plan without invalidating lower commitments. */
export const withBackfilledAllocationRank = (
  current: DeferredObjectiveActivePlanV1,
  allocationRank: number | undefined,
): DeferredObjectiveActivePlanV1 => {
  const { latest } = current;
  if (latest === null || latest.allocationRank !== undefined || allocationRank === undefined) return current;
  return { ...current, latest: { ...latest, allocationRank } };
};

export const resolvePendingReason = (
  diag: ActivePlanObservation,
): DeferredObjectiveActivePlanPendingReason => {
  if (diag.reasonCode === 'objective_waiting_for_plan') return 'not_yet_planned';
  if (diag.reasonCode === 'objective_price_feature_disabled') return 'price_feature_disabled';
  // EV plugged-out / discharging session — surface a dedicated "paused —
  // unplugged" copy variant so the user knows the plan resumes once they
  // plug back in. Without this the hero said the generic "Waiting" with no
  // hint that the action is on the user, not PELS.
  if (diag.reasonCode === 'objective_waiting_for_car') return 'waiting_for_car';
  if (diag.reasonCode === 'objective_invalid_session') return 'invalid_session';
  // A task whose device moved to a separately-metered home is out of scope,
  // not waiting for prices. Keep this distinct so every user surface can name
  // the membership block instead of falling through to the horizon fallback.
  if (diag.reasonCode === 'objective_device_in_sub_home') return 'device_in_sub_home';
  // Same shape one step out: an unmanaged device is not waiting for prices or
  // for a reading, it is waiting for the owner to manage it again. The task
  // holds its place until then rather than ending.
  if (diag.reasonCode === 'objective_device_unmanaged') return 'device_unmanaged';
  // Thermal devices have no shipped bootstrap kWh/°C; tell the user that
  // power readings are what unblock the plan instead of leaving them with an
  // indefinite "Waiting" state. For thermal objectives this also covers
  // `objective_missing_charge_rate` (no executable step yet because
  // `planningPowerKw` is uncalibrated), which is the same cold-start state
  // from the user's point of view.
  if (
    diag.objectiveKind === 'temperature'
      && THERMAL_LEARNING_CAPACITY_REASON_CODES.has(diag.reasonCode)
  ) {
    return 'missing_capacity';
  }
  if (DEVICE_DATA_REASON_CODES.has(diag.reasonCode)) return 'device_data_missing';
  return 'awaiting_horizon_plan';
};

export const createPlanFromDiagnostic = (
  diag: ActivePlanObservation,
  signature: string,
  nowMs: number,
): DeferredObjectiveActivePlanV1 => {
  const diagnosticReasonCode = resolveDiagnosticReasonCode(diag);
  const carChargeLimit = resolveCarChargeLimitOverlay(diag, undefined);
  return {
    liveCompletion: resolveLiveCompletion(diag),
    deviceId: diag.evaluation.deviceId,
    deviceName: diag.deviceName ?? null,
    objectiveKind: diag.objectiveKind,
    ...(diag.preparation ? { preparation: diag.preparation } : {}),
    targetValue: diag.evaluation.requestedTarget,
    deadlineAtMs: diag.evaluation.deadlineAtMs,
    startedAtMs: nowMs,
    pending: true,
    pendingReason: resolvePendingReason(diag),
    ...(diagnosticReasonCode !== undefined ? { diagnosticReasonCode } : {}),
    ...(carChargeLimit !== undefined ? { carChargeLimit } : {}),
    objectiveSignature: signature,
    original: null,
    latest: null,
  };
};

// Producer-resolved display rate (kWh per °C / %) for the plan-inputs row.
// Collapses the bootstrap-vs-learned branching the settings UI used to do
// (`resolveKwhPerUnitDisplayRate`): the diagnostic carries the same value the
// UI displayed — the learned profile mean for `learned`, or the EV bootstrap
// constant for `bootstrap` — on `kWhPerUnitBanded`. `null` when the resolver
// short-circuited (no source) or the value isn't a usable positive number.
const resolveRateMean = (diag: ActivePlanObservation): number | null => {
  // An exact rate (an energy task: one kWh of progress per kWh) has nothing
  // to show as "energy needed per unit", so the row stays hidden.
  if (diag.kwhPerUnitSource === null || diag.kwhPerUnitSource === 'exact') return null;
  const rate = diag.kWhPerUnitBanded;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : null;
};

// Producer-resolved presentation-speed mode. `bootstrap` source (EV cold-start,
// no learned profile yet) maps to `learning`; everything else is `auto`. The
// settings UI keeps the enum->human-string map ("Auto" / "Learning…") per
// `feedback_ui_text_shared_with_logs`; the recorder persists only the enum.
const resolveSpeedMode = (
  source: NonNullable<ActivePlanObservation['kwhPerUnitSource']>,
): 'auto' | 'learning' => (source === 'bootstrap' ? 'learning' : 'auto');

const revisionPriceFields = (
  diag: ActivePlanObservation,
  partialPriceSchedule: DeferredObjectivePartialPriceSchedule | undefined,
  previousPricesUpTo: number | null | undefined,
): Pick<DeferredObjectiveActivePlanRevisionV1, 'computedFromPricesUpTo' | 'partialPriceSchedule'> => {
  const priceWatermark = resolveHorizonPriceWatermark(diag.evaluation);
  return partialPriceSchedule === undefined
    ? { computedFromPricesUpTo: resolvePersistedPricesUpTo(priceWatermark, previousPricesUpTo) }
    : { computedFromPricesUpTo: priceWatermark, partialPriceSchedule };
};

const chargingContinuityField = (
  chargingContinuity: DeferredObjectiveActivePlanRevisionV1['chargingContinuity'],
): Pick<DeferredObjectiveActivePlanRevisionV1, 'chargingContinuity'> => (
  chargingContinuity === undefined ? {} : { chargingContinuity }
);

/** A join added to a saved plan comes on top of the joins the plan already holds. */
const mergeChargingContinuity = (
  added: DeferredObjectiveActivePlanRevisionV1['chargingContinuity'],
  saved: DeferredObjectiveActivePlanRevisionV1['chargingContinuity'],
): DeferredObjectiveActivePlanRevisionV1['chargingContinuity'] => {
  if (!added || !saved || added.priceUnit !== saved.priceUnit) return added ?? saved;
  return {
    breaksAvoided: saved.breaksAvoided + added.breaksAvoided,
    extraCost: saved.extraCost + added.extraCost,
    priceUnit: added.priceUnit,
  };
};

export const carryMergedCommitmentFields = (
  revision: DeferredObjectiveActivePlanRevisionV1,
  previous: DeferredObjectiveActivePlanRevisionV1,
  replaceCommitment: boolean,
): DeferredObjectiveActivePlanRevisionV1 => {
  if (replaceCommitment) return revision;
  const previousPowerKw = previous.learnedHeatingDeliveryKw;
  const currentPowerKw = revision.learnedHeatingDeliveryKw;
  // Retained floors can still need their slower learned delivery to reserve
  // peak admission power across the interval.
  const learnedHeatingDeliveryKw = previousPowerKw === undefined
    ? currentPowerKw : Math.min(previousPowerKw, currentPowerKw ?? previousPowerKw);
  return {
    ...revision,
    ...chargingContinuityField(mergeChargingContinuity(revision.chargingContinuity, previous.chargingContinuity)),
    ...(learnedHeatingDeliveryKw === undefined ? {} : { learnedHeatingDeliveryKw }),
  };
};

const buildRevisionDurationFields = (
  planningSpeedKw: number | null,
  energyNeededKWh: number,
): Pick<DeferredObjectiveActivePlanRevisionV1, 'planningSpeedKw' | 'estimatedDurationText'> => {
  if (planningSpeedKw === null || !Number.isFinite(planningSpeedKw) || planningSpeedKw <= 0) return {};
  const estimatedDurationText = formatEstimatedDuration(energyNeededKWh, planningSpeedKw);
  return {
    planningSpeedKw,
    ...(estimatedDurationText !== null ? { estimatedDurationText } : {}),
  };
};

export const buildRevision = (
  diag: ActivePlanObservation,
  hours: DeferredObjectivePlanInterval[],
  revision: number,
  reason: DeferredObjectiveActivePlanRevisionReason,
  nowMs: number,
  // The prior revision's price-availability watermark, carried forward when this
  // diagnostic stamped none (a frozen mid-hour read or a transient prices-missing
  // cycle that still wrote a revision). Resetting it to `null` would blind the
  // NEXT fresh revision's advance check (`previous === null ⇒ not an advance`)
  // and re-mislabel a genuine Nordpool publish as `schedule_revised`. Undefined
  // for the first revision (no prior watermark to preserve).
  previousPricesUpTo?: number | null,
  previousReservationSegments?: DeferredObjectiveActivePlanReservationSegmentV1[],
): DeferredObjectiveActivePlanRevisionV1 => {
  // The recorder only builds revisions for allocated evaluations.
  const horizonPlan = allocatedTaskPlan(diag.evaluation);
  // Persist `kwhPerUnitSource` only when the diagnostic actually consulted a
  // profile (or its bootstrap fallback). `null` means the resolver short-
  // circuited (e.g. target already met) — omit the field rather than write
  // a misleading value.
  const source = diag.kwhPerUnitSource;
  // Producer-resolved flat display rate (kWh/°C or kWh/%). Suppressed (left
  // null) when the resolver short-circuited or the value isn't usable; see
  // `resolveRateMean`.
  const rateMean = resolveRateMean(diag);
  const energyNeededKWh = roundKWh(horizonPlan.energyNeededKWh);
  // Mean-based expected energy, rounded to match `energyNeededKWh`. Persisted
  // only when it differs from the buffered figure, so steady devices stay
  // byte-stable across revisions and the UI's range collapses to one number.
  const energyExpectedKWhRaw = diag.energyExpectedKWh;
  const energyExpectedKWh = typeof energyExpectedKWhRaw === 'number' ? roundKWh(energyExpectedKWhRaw) : null;
  const reservationSegments = diag.allocation ? actionSegments(diag.allocation)
    : buildReservationSegmentsFromHorizonPlan(diag, hours, previousReservationSegments);
  return {
    revision,
    revisedAtMs: nowMs,
    ...revisionPriceFields(diag, horizonPlan.partialPriceSchedule, previousPricesUpTo),
    reason,
    progressDirection: diag.progressDirection,
    hours,
    ...chargingContinuityField(horizonPlan.chargingContinuity),
    reservationSegments,
    ...(diag.learnedHeatingDeliveryKw === undefined ? {} : { learnedHeatingDeliveryKw: diag.learnedHeatingDeliveryKw }),
    // Round to milliWh to match `plannedKWh`. Without rounding,
    // floating-point accumulation in the kWh/unit-band integrator (or the
    // simple multiply on the unbanded path) can produce ~1e-15 kWh drift
    // that would appear in persisted output even when the underlying
    // allocation is byte-identical.
    energyNeededKWh,
    ...(energyExpectedKWh !== null && energyExpectedKWh !== energyNeededKWh
      ? { energyExpectedKWh }
      : {}),
    planStatus: reportedPlanStatus(diag, horizonPlan),
    ...(source !== null ? { kwhPerUnitSource: source } : {}),
    // Producer-resolved flat display fields (see `resolveRateMean` /
    // `resolveSpeedMode`). Gated on `source !== null` alongside
    // `kwhPerUnitSource` so revisions where the resolver short-circuited
    // (target already met) stay byte-stable and consumers fall back to the
    // plan's carried provenance (`resolvePlanKwhPerUnit`). `rateMean` is
    // further suppressed when it didn't resolve to a usable positive number so
    // we don't persist a misleading `null`.
    ...(source !== null ? { speedMode: resolveSpeedMode(source) } : {}),
    ...(rateMean !== null ? { rateMean } : {}),
    ...revisionShortfall(horizonPlan),
    ...buildRevisionDurationFields(diag.planningSpeedKw, energyNeededKWh),
    ...(diag.allocationRank === undefined ? {} : { allocationRank: diag.allocationRank }),
    ...(diag.allocationContext
      ? { allocationContext: diag.allocationContext }
      : {}),
  };
};

// Per-plan provenance is best-effort and only written when a rate source
// resolved; otherwise the recorder carries the plan's previous provenance
// forward, and a plan without one shows no confidence signal.
export const resolveProvenance = (
  diag: ActivePlanObservation,
): DeferredObjectiveActivePlanV1['kwhPerUnitProvenance'] | undefined => {
  const source = diag.kwhPerUnitSource;
  if (source === null) return undefined;
  const learnedKwh = source === 'learned' ? diag.kWhPerUnitBanded : null;
  const confidence = source === 'learned' && isProvenanceConfidence(diag.rateConfidence)
    ? diag.rateConfidence
    : null;
  const displayConfidence = source === 'learned' && isProvenanceConfidence(diag.displayConfidence)
    ? diag.displayConfidence
    : null;
  return {
    source,
    kWhPerUnit: typeof learnedKwh === 'number' && Number.isFinite(learnedKwh) ? learnedKwh : null,
    acceptedSamples: source === 'learned' ? diag.kwhPerUnitAcceptedSamples : 0,
    confidence,
    displayConfidence,
    lastAcceptedAtMs: source === 'learned' ? diag.kwhPerUnitLastAcceptedAtMs : null,
  };
};

const isProvenanceConfidence = (
  value: string | null,
): value is 'low' | 'medium' | 'high' => (
  value === 'low' || value === 'medium' || value === 'high'
);

// Bounded most-recent-first log of past revisions kept on the active plan
// record so the smart-task detail page can render a revision-history panel
// without re-fetching anything. Each replan prepends the previous `latest`
// onto the array and slices to this cap (FIFO prune). 20 covers any
// realistic smart-task lifecycle — schedule-changing replans are typically
// single-digit per task.
//
// Worst-case size per device: ~48-bucket horizon × 20 revisions × ~50 B JSON
// per bucket ≈ 48 KB of buckets, plus per-revision metadata (~1 KB total)
// pushes the upper bound to ~60 KB. Even with ten chatty devices that's 600 KB
// against the 30 MB Homey RSS headroom (`project_homey_rss_limit`); the cap
// is comfortable, not tight.
export const MAX_HISTORY_REVISIONS = 20;

// `objectiveChanged` discards the previous commitment entirely and seeds a
// fresh one from the live `hours`. `scheduleChanged` (e.g. phase-2
// expansion grew the commitment) advances `committedAtMs` and persists the
// merged `effectiveHours`. Otherwise the existing commitment is preserved
// so within-schedule metadata drift doesn't visibly reshape the timestamp.
export const resolveCommitment = (
  objectiveChanged: boolean,
  scheduleChanged: boolean,
  effectiveHours: DeferredObjectivePlanInterval[],
  previous: DeferredObjectiveActivePlanV1['commitment'],
  nowMs: number,
): DeferredObjectiveActivePlanV1['commitment'] => {
  // `effectiveHours` is the live hours for objectiveChanged and the merge for
  // scheduleChanged, so the persisted commitment matches `latest.hours` exactly.
  if (objectiveChanged || scheduleChanged) {
    return { committedAtMs: nowMs, hours: effectiveHours };
  }
  return previous;
};

export function withDepartureTailOverlay(
  plan: DeferredObjectiveActivePlanV1, diag: ActivePlanObservation,
): DeferredObjectiveActivePlanV1 {
  const next = plannedTaskPlan(diag.evaluation)?.departureTail;
  if (!next || plan.departureTail?.kind === next.kind) return plan;
  if (plan.departureTail?.kind === 'scheduled' && next.kind === 'lost') return { ...plan, departureTail: next };
  return plan;
}

export function departureTailField(
  tail: DeferredObjectiveActivePlanV1['departureTail'],
): Pick<DeferredObjectiveActivePlanV1, 'departureTail'> {
  return tail === undefined ? {} : { departureTail: tail };
}
