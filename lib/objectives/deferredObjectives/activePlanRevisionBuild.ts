/**
 * Pure plan/revision construction and replan-decision helpers for the
 * deferred-objective active-plan recorder. Split out of `activePlanRecorder.ts`
 * so that file stays the recorder class + persistence lifecycle; everything
 * here is a stateless transform over a diagnostic / persisted record (no
 * recorded-revision state, no I/O). `activePlanRecorder.ts` re-exports the two
 * public types below so importers keep their `./activePlanRecorder` path.
 *
 * Behaviour is identical to the previous in-file definitions — moved verbatim.
 */
import { allocatedTaskPlan } from './taskEvaluation';
import type { DeferredObjectiveHorizonPlan } from './types';
import type {
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanReservationSegmentV1,
  DeferredObjectiveActivePlanPendingReason,
  DeferredObjectiveActivePlanRevisionReason,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
  DeferredObjectiveActivePlansV2,
  DeferredObjectivePartialPriceSchedule,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  formatEstimatedDuration,
} from './activePlanDuration';
import {
  refreshActivePlanLiveFacts, resolveCarChargeLimitOverlay, resolveDiagnosticReasonCode, resolveLiveCompletion,
} from './activePlanDiagnosticReason';
import { resolveFloorShortfallCause } from './floorShortfallCause';
import {
  hasPartialPriceHorizonAdvanced,
  resolveHorizonPriceWatermark,
  resolvePersistedPricesUpTo,
} from './replanReason';
import type { DeferredObjectiveDiagnostic } from './diagnosticsBridge';
import type {
  DeferredObjectivePlanRevisionEvent,
  DeferredObjectivePlanRevisionWrittenEvent,
} from './planRevisionBus';
import type { DeferredObjectiveReportedStatus } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  buildReservationSegmentsFromHorizonPlan,
  resolveProjectedFinishAtMs,
} from './activePlanSchedule';
import { roundKWh } from './activePlanMath';
import { buildObjectiveSignature, compareObjectiveSignatures } from './activePlanSignature';
import type {
  DeferredObjectivePreparationOrigin,
  DeferredObjectiveRescuePermissions,
  DeferredObjectiveSettingsKind,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import { resolveEffectivePlanStatus } from '../../../packages/shared-domain/src/smartTaskCopy/listStatus';
import { isTaskSatisfied } from './taskCompletion';

// Settled Flow status follows operational completion. A forecast below allocation
// precision may need no booking while the requested obligation remains unmet.
export const reportedPlanStatus = (
  diag: DeferredObjectiveDiagnostic,
  horizonPlan: DeferredObjectiveHorizonPlan,
): DeferredObjectiveActivePlanRevisionV1['planStatus'] => {
  if (isTaskSatisfied(diag.evaluation.completion)) return 'satisfied';
  return horizonPlan.status === 'satisfied' ? 'on_track' : horizonPlan.status;
};

export type ActivePlanPersistDeps = {
  load: () => DeferredObjectiveActivePlansV2 | null;
  save: (plans: DeferredObjectiveActivePlansV2) => void;
  onRevisionWritten?: (event: DeferredObjectivePlanRevisionEvent) => void;
};

export type ActivePlanFlowCardSeed = {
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

// The event a written revision publishes, or null when neither its allocation
// nor the task's public status moved: an automation then hears nothing.
export const resolvePublicRevisionWrittenEvent = (
  diag: DeferredObjectiveDiagnostic,
  current: DeferredObjectiveActivePlanV1,
  revision: DeferredObjectiveActivePlanRevisionV1,
  reason: DeferredObjectiveActivePlanRevisionReason,
  allocationChanged: boolean,
  /**
   * The status the task PUBLICLY had before this cycle — the committed verdict
   * with any live overlay already applied. Differs from `latest.planStatus`
   * exactly when an overlay was active, and using the raw value there both
   * misreports the transition's origin and can suppress a real one (a device
   * turned back on during the same cycle that settles looks like no change).
   */
  previousEffectivePlanStatus: DeferredObjectiveReportedStatus | null,
  /** The status it publicly has after this cycle. */
  effectivePlanStatus: DeferredObjectiveReportedStatus,
): DeferredObjectivePlanRevisionWrittenEvent | null => {
  if (diag.preparation) return null;
  const publicStatusChanged = previousEffectivePlanStatus !== effectivePlanStatus;
  if (!allocationChanged && !publicStatusChanged) return null;
  return {
    eventType: 'revision_written',
    deviceId: diag.deviceId,
    deviceName: diag.deviceName ?? current.deviceName,
    objectiveKind: diag.objectiveKind,
    revision,
    reason,
    progressDirection: diag.progressDirection,
    previousPlanStatus: previousEffectivePlanStatus,
    previousWasPending: previousEffectivePlanStatus === null,
    allocationChanged,
    projectedFinishAtMs: resolveProjectedFinishAtMs(diag),
    effectivePlanStatus,
  };
};

export const resolveFirstPublicRevisionEvent = (
  diag: DeferredObjectiveDiagnostic,
  previous: DeferredObjectiveActivePlanV1 | undefined,
  written: DeferredObjectiveActivePlanV1,
  revision: DeferredObjectiveActivePlanRevisionV1,
): DeferredObjectivePlanRevisionWrittenEvent | null => {
  if (!previous || (!previous.pending && previous.latest !== null)) return null;
  return resolvePublicRevisionWrittenEvent(
    diag, previous, revision, revision.reason, false, null, resolveEffectivePlanStatus(revision.planStatus, written),
  );
};

export const buildSignatureFromDiagnostic = (diag: DeferredObjectiveDiagnostic): string | null => {
  if (diag.deadlineAtMs === null) return null;
  return buildObjectiveSignature({
    objectiveKind: diag.objectiveKind,
    targetValue: diag.targetValue,
    deadlineAtMs: diag.deadlineAtMs,
    enforcement: diag.enforcement,
    progressDirection: diag.progressDirection,
    rescue: diag.rescue,
    preparation: diag.preparation,
    departureMode: diag.departureMode,
  });
};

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

// Reason codes from `diagnosticsBridge` that indicate the device-data side of the diagnostic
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

// A frozen-served diagnostic (allocator skipped — transient price-horizon gap,
// or a live step-ladder gap; declared via `horizonPlan.frozenRead`) is a
// projection of the record's OWN persisted commitment: there is no new
// allocation to settle, its `statusDetail` is a representative placeholder
// (`FROZEN_STATUS_DETAIL`) — a drift- or deviation-triggered settle write from it
// would overwrite the authoritative revision with degraded data (regressed
// `floorShortfallCause`). The recorder therefore never treats a
// replan as due on such a cycle; genuine drift is recorded at the next FRESH
// settle. The per-cycle `diagnosticReasonCode` refresh is unaffected, so
// chip/overlay recovery stays immediate.
export const isFrozenServedDiagnostic = (diag: DeferredObjectiveDiagnostic): boolean => (
  diag.evaluation.planning.kind === 'allocated' && diag.evaluation.planning.plan.frozenRead === true
);

/** Keep already committed lower plans compatible with changes made around their reservations. */
export const preserveLowerPriorityContext = (
  diagnostic: DeferredObjectiveDiagnostic,
  revision: DeferredObjectiveActivePlanRevisionV1,
  latest: DeferredObjectiveActivePlanRevisionV1,
): DeferredObjectiveActivePlanRevisionV1 => {
  if (!diagnostic.releasesIdleBookings && !diagnostic.restoresIdleBookings) return revision;
  return {
    ...revision,
    lowerPriorityContext: latest.lowerPriorityContext ?? { revision: latest.revision, revisedAtMs: latest.revisedAtMs },
  };
};

/**
 * A queue turn that could not allocate keeps its revision and records the
 * context it was reviewed in, so the saved commitment is served there.
 */
const withReviewedContext = (
  current: DeferredObjectiveActivePlanV1,
  diag: DeferredObjectiveDiagnostic,
): DeferredObjectiveActivePlanV1 => {
  const { latest } = current;
  const reviewed = diag.allocationContextSignature;
  if (diag.contextReviewed !== true || latest === null || reviewed === undefined
    || latest.allocationContextSignature === reviewed) return current;
  return { ...current, latest: { ...latest, allocationContextSignature: reviewed } };
};

/** Refresh the public live facts while preserving the settled revision. */
export const withDiagnosticOverlay = (
  current: DeferredObjectiveActivePlanV1,
  diag: DeferredObjectiveDiagnostic,
): DeferredObjectiveActivePlanV1 => withReviewedContext(refreshActivePlanLiveFacts(current, diag), diag);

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
  diag: DeferredObjectiveDiagnostic,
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
  diag: DeferredObjectiveDiagnostic,
  signature: string,
  nowMs: number,
): DeferredObjectiveActivePlanV1 => {
  const diagnosticReasonCode = resolveDiagnosticReasonCode(diag);
  const carChargeLimit = resolveCarChargeLimitOverlay(diag, undefined);
  return {
    liveCompletion: resolveLiveCompletion(diag),
    deviceId: diag.deviceId,
    deviceName: diag.deviceName ?? null,
    objectiveKind: diag.objectiveKind,
    ...(diag.preparation ? { preparation: diag.preparation } : {}),
    targetValue: diag.targetValue,
    deadlineAtMs: diag.deadlineAtMs as number,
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
const resolveRateMean = (diag: DeferredObjectiveDiagnostic): number | null => {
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
  source: NonNullable<DeferredObjectiveDiagnostic['kwhPerUnitSource']>,
): 'auto' | 'learning' => (source === 'bootstrap' ? 'learning' : 'auto');

export const hasImmediateRevisionTrigger = (
  current: DeferredObjectiveActivePlanV1,
  diag: DeferredObjectiveDiagnostic,
  signature: string,
): boolean => compareObjectiveSignatures(current.objectiveSignature, signature).changed
  || current.latest?.allocationContextSignature !== diag.allocationContextSignature
  || hasPartialPriceHorizonAdvanced(current.latest, diag.evaluation);

const revisionPriceFields = (
  diag: DeferredObjectiveDiagnostic,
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
  diag: DeferredObjectiveDiagnostic,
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
  // Callers only invoke buildRevision after `buildHoursFromHorizonPlan` returned
  // allocated, which guarantees a complete operational plan.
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
  // Producer-resolved floor-shortfall verdict. Suppress `none` so steady
  // on-track plans stay byte-stable. `budget` is now the ONLY budget signal a
  // consumer gets: the per-hour share either binds or it doesn't, and there is
  // no separate "the day total was reached" state to report.
  // — see the contract type for the full mapping.
  const floorShortfallCause = resolveFloorShortfallCause(horizonPlan.statusDetail);
  const energyNeededKWh = roundKWh(horizonPlan.energyNeededKWh);
  // Mean-based expected energy, rounded to match `energyNeededKWh`. Persisted
  // only when it differs from the buffered figure, so steady devices stay
  // byte-stable across revisions and the UI's range collapses to one number.
  const energyExpectedKWhRaw = diag.energyExpectedKWh;
  const energyExpectedKWh = typeof energyExpectedKWhRaw === 'number' ? roundKWh(energyExpectedKWhRaw) : null;
  const reservationSegments = buildReservationSegmentsFromHorizonPlan(diag, hours, previousReservationSegments);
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
    ...(floorShortfallCause !== 'none' ? { floorShortfallCause } : {}),
    // Stamped only when it ADDS something: a plan the budget never touched stays
    // byte-stable, and the `sole` case already says it through
    // `floorShortfallCause: 'budget'`. What is left is exactly the case this
    // exists for — a shortfall the budget had a hand in that reports
    // `time_capacity` — so one field carries one fact.
    ...(horizonPlan.budgetContributedToShortfall && floorShortfallCause !== 'budget'
      ? { budgetContributedToShortfall: true as const }
      : {}),
    ...buildRevisionDurationFields(diag.planningSpeedKw, energyNeededKWh),
    ...(diag.allocationRank === undefined ? {} : { allocationRank: diag.allocationRank }),
    ...(diag.allocationContextSignature
      ? { allocationContextSignature: diag.allocationContextSignature }
      : {}),
  };
};

// Per-plan provenance is best-effort and only written when a rate source
// resolved; otherwise the recorder carries the plan's previous provenance
// forward, and a plan without one shows no confidence signal.
export const resolveProvenance = (
  diag: DeferredObjectiveDiagnostic,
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

// Caller already established `sameHourSchedule(latest.hours, hours)`. Returns
// true when consumer-visible status fields drifted across the same set of
// charging hours. Tracked fields and the UI signal each drives:
//   - `planStatus`                       → "Can't fully meet" chip
//   - `floorShortfallCause`              → hero recourse routing
//     (budget-bound → `Open Budget`, otherwise device-side). Squeeze-case
//     repro: `at_risk` stays put while cause flips from `feasible_above_floor`
//     to `limited_by_daily_budget` as background load shifts the per-bucket
//     cap binding; without re-persisting, the recourse would stay device-side.
//   - `budgetContributedToShortfall`       → the same hazard, and worse, because
//     this one moves on a schedule that does not. A floor pinned to its lowest
//     rung persists byte-identical hours while the per-bucket cap drifts across
//     the climbed band, so `planStatus` and `floorShortfallCause` both hold
//     steady and only this flag flips — exactly the steady-state `cannot_meet`
//     plan the signal exists for. Omit it and the copy is unreachable there,
//     and a stale `true` latches once the budget stops binding.
// Legacy fields absent on `latest` resolve to `none`/`0` so unchanged revisions
// don't thrash on the first cycle after upgrade. Per-cycle drift in
// `plannedKWh` / `energyNeededKWh` is intentionally NOT a persist trigger —
// an actively charging EV shrinks `energyNeededKWh` monotonically every cycle.
const hasFallbackTimingChanged = (
  previous: DeferredObjectivePartialPriceSchedule | undefined,
  next: DeferredObjectivePartialPriceSchedule | undefined,
): boolean => {
  const previousFallback = previous?.fallbackWindows;
  const currentFallback = next?.fallbackWindows;
  return previous?.fallbackStartsAtMs !== next?.fallbackStartsAtMs
    || previousFallback?.length !== currentFallback?.length
    || previousFallback?.some((interval, index) => {
      const current = currentFallback?.[index];
      return current?.startsAtMs !== interval.startsAtMs || current.endsAtMs !== interval.endsAtMs;
    }) === true;
};

export const hasMetadataDriftedWithinSchedule = (
  latest: DeferredObjectiveActivePlanRevisionV1,
  horizonPlan: DeferredObjectiveHorizonPlan,
  diag: DeferredObjectiveDiagnostic,
): boolean => {
  const floorShortfallCause = resolveFloorShortfallCause(horizonPlan.statusDetail);
  return diag.heatingDeliveryRateChanged === true
    || (diag.learnedHeatingDeliveryKw !== undefined
      && (latest.learnedHeatingDeliveryKw === undefined
        || diag.learnedHeatingDeliveryKw < latest.learnedHeatingDeliveryKw))
    || latest.planStatus !== reportedPlanStatus(diag, horizonPlan)
    || hasFallbackTimingChanged(latest.partialPriceSchedule, horizonPlan.partialPriceSchedule)
    || (latest.floorShortfallCause ?? 'none') !== floorShortfallCause
    // Compared as it would be PERSISTED, not as the plan carries it: the recorder
    // suppresses the flag on the `sole` case (the cause already says it), so
    // comparing the raw plan value would re-persist a budget-bound plan on every
    // single cycle.
    || (latest.budgetContributedToShortfall === true)
      !== (horizonPlan.budgetContributedToShortfall && floorShortfallCause !== 'budget');
};

export const resolveSourceTransition = (params: {
  latest: DeferredObjectiveActivePlanRevisionV1;
  diag: DeferredObjectiveDiagnostic;
}): { sourceChanged: boolean; sourceRefined: boolean } => {
  // Treat absence on `latest` as `learned` so legacy persisted revisions don't
  // appear to transition on the first observation after upgrade.
  const previousSource = params.latest.kwhPerUnitSource ?? 'learned';
  const nextSource = params.diag.kwhPerUnitSource;
  return {
    sourceChanged: nextSource !== null && previousSource !== nextSource,
    sourceRefined: previousSource === 'bootstrap' && nextSource === 'learned',
  };
};

// Relative drift in the learned per-unit energy rate (kWh/°C or kWh/%) above
// which the committed plan's energy assumption is treated as materially stale.
// 15% balances "honest enough to tell the user the plan's energy basis shifted"
// against "don't churn history on profile-learning jitter".
const MEASURED_DEVIATION_RELATIVE_THRESHOLD = 0.15;

// The live learned per-unit energy rate, or null when the diagnostic is still
// on the bootstrap fallback or the resolver short-circuited (target met). This
// is the SAME quantity `resolveProvenance` freezes, so the baseline and the
// live reading compare like with like. It is deliberately NOT instantaneous
// power: a thermostat at temperature or mid-duty-cycle reads ~0 W, but the
// learned rate is accumulated over progress, so an idle cycle contributes no
// sample and the last learned rate stands — no false "delivery collapsed"
// reading.
export const resolveLearnedRateKwh = (diag: DeferredObjectiveDiagnostic): number | null => {
  if (diag.kwhPerUnitSource !== 'learned') return null;
  // Use the sample-driven global mean, NOT `kWhPerUnitBanded`:
  // those are the banded average over the remaining interval and shift as the
  // task crosses bands even with no new samples, which would fire spurious
  // deviations during normal progress. The global mean only moves on real
  // rate drift. See `diagnosticsBridge.kwhPerUnitLearnedMean`.
  const rate = diag.kwhPerUnitLearnedMean;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : null;
};

// True when the live learned energy rate has drifted past the threshold from
// the rate the committed plan was built against (`current.initialKwhPerUnit`).
// Both sides must be a learned rate — that single gate is what keeps thermostat
// live-power swings, EV nameplate cold-starts, and bootstrap estimates from
// ever reaching here. An objective change owns its own stronger reason and
// invalidates the cross-objective comparison, so it suppresses this.
export const hasLearnedRateDeviated = (
  current: DeferredObjectiveActivePlanV1,
  diag: DeferredObjectiveDiagnostic,
  objectiveChanged: boolean,
): boolean => {
  if (objectiveChanged) return false;
  const live = resolveLearnedRateKwh(diag);
  const baseline = current.initialKwhPerUnit;
  if (live === null || typeof baseline !== 'number' || !Number.isFinite(baseline) || baseline <= 0) {
    return false;
  }
  return Math.abs(live - baseline) / baseline >= MEASURED_DEVIATION_RELATIVE_THRESHOLD;
};

// The committed learned-rate baseline carried onto the next revision. Frozen
// when the rate first becomes learned, reset on objective change, and
// re-baselined to the live rate whenever a measured_deviation fires — so a
// sustained drift reports once and gradual drift re-arms after each report.
// Depends only on `current.initialKwhPerUnit` and the live diagnostic, never on
// the previous revision's per-cycle snapshot, so an unrelated null-rate or
// below-threshold revision can neither corrupt the baseline nor break the
// debounce.
export const resolveInitialKwhPerUnit = (
  current: DeferredObjectiveActivePlanV1,
  diag: DeferredObjectiveDiagnostic,
  objectiveChanged: boolean,
  measuredDeviation: boolean,
): number | undefined => {
  const live = resolveLearnedRateKwh(diag) ?? undefined;
  if (objectiveChanged || measuredDeviation) return live;
  return current.initialKwhPerUnit ?? live;
};

// Spreadable persisted fragment for the committed learned-rate baseline:
// carries the key only when defined, so the `objective_changed`/bootstrap
// "no baseline" path drops it cleanly. Kept as a helper so the conditional
// stays out of `maybeWriteReplanRevision`'s complexity budget.
export const toInitialKwhPerUnitField = (
  value: number | undefined,
): { initialKwhPerUnit?: number } => (
  value !== undefined ? { initialKwhPerUnit: value } : {}
);

export const shouldWriteReplanRevision = (
  objectiveChanged: boolean,
  scheduleChanged: boolean,
  metadataDriftedWithinSchedule: boolean,
  sourceChanged: boolean,
  measuredDeviation: boolean,
): boolean => (
  objectiveChanged || scheduleChanged
    || metadataDriftedWithinSchedule || sourceChanged
    || measuredDeviation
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
  plan: DeferredObjectiveActivePlanV1, diag: DeferredObjectiveDiagnostic,
): DeferredObjectiveActivePlanV1 {
  const next = diag.horizonPlan?.departureTail;
  if (!next || plan.departureTail?.kind === next.kind) return plan;
  if (plan.departureTail?.kind === 'scheduled' && next.kind === 'lost') return { ...plan, departureTail: next };
  return plan;
}

export function departureTailField(
  tail: DeferredObjectiveActivePlanV1['departureTail'],
): Pick<DeferredObjectiveActivePlanV1, 'departureTail'> {
  return tail === undefined ? {} : { departureTail: tail };
}
