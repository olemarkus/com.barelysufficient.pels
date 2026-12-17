import { resolveFloorShortfallCause } from './floorShortfallCause';
import {
  hoursWithPlannedEnergy, scheduledTaskIntervals,
} from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import { gridImportTargetKw } from '../../../packages/shared-domain/src/settings/powerLimits';
import type { PowerLimitAxis, PowerLimitSettings } from '../../../packages/contracts/src/capacitySettings';
import { powerLimitsAt } from '../../power/heldCapacityLimit';
import type { DeferredObjectiveRescuePermissions } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type {
  DeferredObjectivePlanPreviewCandidate,
  DeferredObjectivePlanPreviewEstimate,
  DeferredObjectivePlanPreviewInterval,
  DeferredObjectivePlanPreviewStatus,
  DeferredObjectivePlanPreviewUnavailableReason,
} from '../../../packages/contracts/src/deferredObjectivePlanPreview';
import { priceRateLabelToAmountUnit } from '../../../packages/shared-domain/src/price/priceUnitLabel';
import { roundKWh } from './activePlanMath';
import { buildHoursFromHorizonPlan, resolveProjectedFinishAtMs } from './activePlanSchedule';
import {
  buildDeferredObjectiveDiagnostics,
  type DeferredObjectiveDiagnostic,
  type TaskEvaluationReaders,
  type TaskEvaluationSnapshot,
} from './diagnosticsBridge';
import {
  buildDeferredObjectivePolicyBucketPrices,
  buildDeferredObjectivePolicyWindowPrices,
} from './policyHorizon';
import type { PriceHorizonEntry } from '../../../packages/planner-types/src/priceHorizon';
import type { BuildPriceHorizon } from './diagnosticTypes';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import { isSameGoalObligation, type StoredObjectiveEntry } from './goalIdentity';

/**
 * Instant estimate of the plan the planner WOULD produce for a candidate that
 * is not persisted. The candidate joins the live device/objective roster, so
 * higher-priority tasks are allocated first and it sees only their residual
 * capacity.
 *
 * The snapshot is the main home's, built by the same `TaskEvaluationSource` the
 * live lanes read: the candidate is planned against the live roster, so the
 * preview is priority-aware. The candidate's own device (already produced by
 * `toPlanDevice`) is among its devices when it is in the current snapshot; when
 * it is not, the projection comes back `unavailable`, matching the planner's
 * `objective_missing_device` path. The readers are that source's too: a higher
 * task stalled at its target reserves nothing against the candidate, and a
 * candidate that re-arms the energy task already running (same device, same
 * deadline) keeps what it has fed while any other starts from nothing.
 *
 * Fidelity comes from reuse, not re-implementation: this builds a diagnostic
 * through the exact `buildDeferredObjectiveDiagnostics` pipeline the live plan
 * cycle uses (`resolveObjectiveProgress` → `resolveProfileEnergy` →
 * `resolveObjectiveSteps` → `buildDeferredObjectivePolicyHorizon` →
 * `resolveHorizonPlanWithRescue`), then derives the schedule and finish with
 * the same `buildHoursFromHorizonPlan` / `resolveProjectedFinishAtMs` helpers
 * the active-plan recorder calls. The candidate is always solved fresh; higher
 * tasks may keep their settled commitments. Preview never mutates them.
 *
 * `priceRateLabel` is the price-RATE label from the price store (e.g.
 * "øre/kWh", "NOK", "price units"). It is converted to a total-amount money unit
 * before being attached to the (total) `costEstimate`, so a UI never renders a
 * total as a per-kWh rate.
 */
export const previewDeferredObjectivePlan = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  deviceId: string,
  candidate: DeferredObjectivePlanPreviewCandidate,
  priceRateLabel: string,
): DeferredObjectivePlanPreviewEstimate => {
  // The candidate joins the live roster, so the tasks ahead of it reserve first
  // and it sees only their residual capacity. Even an excluded candidate gets
  // a diagnostic explaining its exclusion.
  const previous: StoredObjectiveEntry | undefined = snapshot.settings.objectivesByDeviceId[deviceId];
  const next = withEnabled(candidate);
  const continuesEnergyGoal = previous && next.kind === 'energy' && isSameGoalObligation(previous, next);
  const previewEntry: StoredObjectiveEntry = {
    ...next,
    ...(continuesEnergyGoal && previous.goalIdentity ? { goalIdentity: previous.goalIdentity } : {}),
  };
  const previewReaders = continuesEnergyGoal || candidate.kind !== 'energy' ? readers : {
    ...readers,
    getDeliveredEnergyKWh: (...args: Parameters<TaskEvaluationReaders['getDeliveredEnergyKWh']>) => (
      args[0] === deviceId ? 0 : readers.getDeliveredEnergyKWh(...args)
    ),
    getEnergyIdleState: (...args: Parameters<TaskEvaluationReaders['getEnergyIdleState']>) => (
      args[0] === deviceId ? undefined : readers.getEnergyIdleState(...args)
    ),
    isReservationSuppressed: (...args: Parameters<TaskEvaluationReaders['isReservationSuppressed']>) => (
      args[0] !== deviceId && readers.isReservationSuppressed(...args)
    ),
  };
  const diag = buildDeferredObjectiveDiagnostics({
    ...snapshot,
    settings: {
      ...snapshot.settings,
      objectivesByDeviceId: {
        ...snapshot.settings.objectivesByDeviceId,
        [deviceId]: previewEntry,
      },
    },
  }, previewReaders,
  { kind: 'preview', candidateDeviceId: deviceId },
  ).find((diagnostic) => diagnostic.deviceId === deviceId);
  if (!diag) throw new Error(`Preview candidate ${deviceId} missing from its own roster`);
  return buildEstimateFromDiagnostic(diag, snapshot, candidate, priceRateLabel, readers.buildPriceHorizon);
};

// Reflect the (already-gated) candidate rescue permissions onto a flat
// surviving-permissions shape for the estimate, so a summary UI renders only
// what the rescue would actually grant. Absent when the candidate carried no
// rescue permissions at all (older candidate / no opt-in) so the UI hides the
// block rather than claiming a permission the rescue won't grant.
const resolveGrantedRescuePermissions = (
  rescue: DeferredObjectiveRescuePermissions | undefined,
): { exemptFromBudget: boolean; limitLowerPriorityDevices: boolean; pauseLowerPriorityDevices: boolean }
  | undefined => {
  if (rescue === undefined) return undefined;
  return {
    exemptFromBudget: rescue.exemptFromBudget !== undefined,
    limitLowerPriorityDevices: rescue.limitLowerPriorityDevices !== undefined,
    pauseLowerPriorityDevices: rescue.pauseLowerPriorityDevices !== undefined,
  };
};

// No plan could be projected: null numerics rather than an invented plan. It
// carries no granted rescue permissions; only a caller that has gated the
// candidate (`buildEstimateFromDiagnostic`) knows which survive, and adds them.
export const buildUnavailableDeferredObjectivePlanEstimate = (
  reason: DeferredObjectivePlanPreviewUnavailableReason,
): DeferredObjectivePlanPreviewEstimate => ({
  status: 'unavailable',
  budgetRole: 'none',
  unavailableReason: reason,
  scheduledHours: [],
  projectedFinishAtMs: null,
  energyEstimateKWh: null,
  energyExpectedKWh: null,
  costEstimate: null,
});

// Fraction of the hard cap the measured draw must reach to count as "at cap".
// The preview cannot promise live capacity; only flag when the house is
// genuinely pressed against the physical ceiling, not merely busy.
const AT_CAP_THRESHOLD = 0.98;

// The draw at which each enabled limit counts as pressed: 98% of the hard cap
// itself (not the pace the probes run at), and the grid import target, which
// live control already holds import at, so 98% of the configured grid limit is
// a level the draw almost never reaches. The lower one is reached first, so it is
// the one pressed; `null` when no power limit is enabled.
const resolvePressedAt = (settings: PowerLimitSettings): { limit: PowerLimitAxis; kw: number } | null => {
  const capacityKw = settings.capacityEnabled ? settings.limitKw * AT_CAP_THRESHOLD : null;
  const gridKw = settings.gridImportLimitKw === null ? null : gridImportTargetKw(settings.gridImportLimitKw);
  if (gridKw !== null && (capacityKw === null || gridKw <= capacityKw)) return { limit: 'grid', kw: gridKw };
  return capacityKw === null ? null : { limit: 'capacity', kw: capacityKw };
};

// Factual at-limit signal: is the candidate scheduled to run in the CURRENT clock
// hour while the measured whole-home draw is already pressed against an ENABLED
// power limit (`resolvePressedAt`)? The schedule estimate cannot promise live
// capacity, so this corrects its "runs now" implication with a measured fact
// (draw vs limit), NEVER a suggestion to raise the limit (the cap is physical).
// It names that limit, so the note never blames a hard cap that is switched off.
// Returns undefined when the inputs can't support the claim (no scheduled current
// hour, no whole-home reading yet, no power limit enabled, the limit not reached)
// so the UI omits the line rather than guessing. The last reading holds until the
// next one: a meter that went silent is `lib/power`'s to escalate, not this
// line's to second-guess.
const resolveAtPowerLimitNow = (
  scheduledHours: readonly DeferredObjectivePlanPreviewInterval[],
  snapshot: TaskEvaluationSnapshot,
): PowerLimitAxis | undefined => {
  const { nowMs, powerTracker } = snapshot;
  // The power-limit settings carry the level `atPowerLimitNow` is measured
  // against; the probes ran at the planning ceiling the policy horizon resolved
  // from the same settings.
  const pressedAt = resolvePressedAt(powerLimitsAt(snapshot.powerLimits, nowMs));
  if (pressedAt === null) return undefined;
  const runsCurrentHour = scheduledHours.some((hour) => hour.startsAtMs <= nowMs && nowMs < hour.endsAtMs);
  if (!runsCurrentHour) return undefined;
  const { lastPowerW } = powerTracker;
  if (lastPowerW === undefined) return undefined;
  return lastPowerW / 1000 >= pressedAt.kw ? pressedAt.limit : undefined;
};

// Re-attach `enabled: true`, building each union member explicitly per `kind`.
// Constructing field-by-field (rather than spreading the candidate) keeps the
// result well-typed as `DeferredObjectiveSettingsEntry` without an `any`/`as`
// cast — a spread of the distributed-`Omit` candidate widens away the
// discriminant in TS's view. `rescue` is forwarded only when present so the
// optional stays absent rather than `undefined`.
const withEnabled = (
  candidate: DeferredObjectivePlanPreviewCandidate,
): DeferredObjectiveSettingsEntry => {
  if (candidate.kind === 'ev_soc') {
    return {
      enabled: true,
      kind: 'ev_soc',
      enforcement: candidate.enforcement,
      targetPercent: candidate.targetPercent,
      deadlineAtMs: candidate.deadlineAtMs,
      ...(candidate.departureMode ? { departureMode: candidate.departureMode } : {}),
      ...(candidate.rescue ? { rescue: candidate.rescue } : {}),
    };
  }
  if (candidate.kind === 'energy') {
    return {
      enabled: true,
      kind: 'energy',
      enforcement: 'soft',
      targetEnergyKWh: candidate.targetEnergyKWh,
      deadlineAtMs: candidate.deadlineAtMs,
      ...(candidate.scheduleSource ? { scheduleSource: candidate.scheduleSource } : {}),
      ...(candidate.rescue ? { rescue: candidate.rescue } : {}),
    };
  }
  return {
    enabled: true,
    kind: 'temperature',
    enforcement: 'soft',
    targetTemperatureC: candidate.targetTemperatureC,
    deadlineAtMs: candidate.deadlineAtMs,
    ...(candidate.rescue ? { rescue: candidate.rescue } : {}),
  };
};

// A thermal device with no usable energy profile yet — either no learned/bootstrap
// kWh-per-unit (`objective_missing_capacity`) or a learned rate but no executable
// step because `planningPowerKw` is uncalibrated (`objective_missing_charge_rate`).
// From the user's view both are the same "PELS hasn't observed this device draw
// power yet" cold-start, so they earn the same `needs_observation` copy. Mirrors
// `THERMAL_LEARNING_CAPACITY_REASON_CODES` in `activePlanRecorder`; the
// `temperature` guard keeps an EV's `objective_missing_charge_rate` (a real missing
// charger reading, not an observation gap) on the generic message.
const isThermalObservationGap = (diag: DeferredObjectiveDiagnostic): boolean => (
  diag.objectiveKind === 'temperature'
  && (diag.reasonCode === 'objective_missing_capacity'
    || diag.reasonCode === 'objective_missing_charge_rate')
);

const buildEstimateFromDiagnostic = (
  diag: DeferredObjectiveDiagnostic,
  snapshot: TaskEvaluationSnapshot,
  candidate: DeferredObjectivePlanPreviewCandidate,
  priceRateLabel: string,
  buildPriceHorizon: BuildPriceHorizon,
): DeferredObjectivePlanPreviewEstimate => {
  const { nowMs } = snapshot;
  const { deadlineAtMs } = candidate;
  // The candidate handed to this producer is ALREADY gated by the caller
  // (the request service gates extra permissions before this), so its `rescue`
  // is the surviving permission set — reflect it onto the estimate verbatim.
  const grantedRescuePermissions = resolveGrantedRescuePermissions(candidate.rescue);
  const granted = grantedRescuePermissions ? { grantedRescuePermissions } : {};
  // No horizon plan attached → the planner could not project (missing prices,
  // missing device reading, price feature off, …). Surface `unavailable` with
  // null numerics rather than inventing a plan. When the cause is specifically a
  // thermal energy-profile gap (PELS hasn't observed this device draw power yet),
  // tag it so the UI can say "PELS must observe this device first" instead of
  // falsely blaming prices.
  if (!diag.horizonPlan) {
    return { ...buildUnavailableDeferredObjectivePlanEstimate(resolvePreviewUnavailableReason(diag)), ...granted };
  }
  // The hours the device is planned to run; a 0 kWh booking promises nothing to show.
  const scheduledHours: DeferredObjectivePlanPreviewInterval[] = hoursWithPlannedEnergy(
    scheduledTaskIntervals({
      hours: buildHoursFromHorizonPlan(diag.evaluation) ?? [],
      ...(diag.horizonPlan.partialPriceSchedule === undefined ? {} : {
        partialPriceSchedule: diag.horizonPlan.partialPriceSchedule,
      }),
    }),
  );
  const priceHorizon = buildPriceHorizon(nowMs, deadlineAtMs, snapshot.priceBasis);
  const cost = resolveCostEstimate(diag.horizonPlan, priceHorizon);
  // `costEstimate` is a TOTAL amount (Σ kWh × price), so it must be labelled
  // with the money unit, never the per-kWh rate label `priceRateLabel` carries.
  const costUnit = priceRateLabelToAmountUnit(priceRateLabel);
  // Hourly price curve across the now→deadline window for the preview chart: the
  // planning prices the candidate's own horizon was allocated on, so the curve
  // ranks the hours the way the schedule did, epoch-hour-floored on the same basis
  // as `scheduledHours` so the widget joins them by `startsAtMs`. Read only once a
  // plan exists.
  const priceSeries = buildDeferredObjectivePolicyWindowPrices(priceHorizon, nowMs, deadlineAtMs)
    .map((point) => ({ startsAtMs: point.startMs, endsAtMs: point.endMs, price: point.price }));
  const atPowerLimitNow = resolveAtPowerLimitNow(scheduledHours, snapshot);
  const floorShortfallCause = resolveFloorShortfallCause(diag.horizonPlan.statusDetail);
  let budgetRole: DeferredObjectivePlanPreviewEstimate['budgetRole'] = 'none';
  if (floorShortfallCause === 'budget') budgetRole = 'sole';
  else if (floorShortfallCause === 'time_capacity' && diag.horizonPlan.budgetContributedToShortfall) {
    budgetRole = 'contributing';
  }
  return {
    status: resolvePreviewStatus(diag.horizonPlan.status),
    ...(diag.horizonPlan.departureTail ? { departureTail: diag.horizonPlan.departureTail } : {}),
    budgetRole,
    ...(floorShortfallCause !== 'none' ? { floorShortfallCause } : {}),
    scheduledHours,
    projectedFinishAtMs: resolveProjectedFinishAtMs(diag),
    // Match the recorder: persist the buffered `energyNeededKWh` rounded to
    // milliWh as the planned figure.
    energyEstimateKWh: roundKWh(diag.horizonPlan.energyNeededKWh),
    energyExpectedKWh: resolveEnergyExpectedKWh(diag),
    costEstimate: cost,
    ...(cost !== null && costUnit ? { costUnit } : {}),
    ...(priceSeries.length > 0 ? { priceSeries } : {}),
    ...(atPowerLimitNow !== undefined ? { atPowerLimitNow } : {}),
    ...granted,
  };
};

// `diag.status` is `'unknown' | DeferredObjectiveHorizonStatus`; the `unknown`
// case is handled before this is called (no horizonPlan), so the remaining
// values map 1:1 to the preview status union.
const resolvePreviewStatus = (
  status: NonNullable<DeferredObjectiveDiagnostic['horizonPlan']>['status'],
): DeferredObjectivePlanPreviewStatus => status;

const resolvePreviewUnavailableReason = (
  diag: DeferredObjectiveDiagnostic,
): DeferredObjectivePlanPreviewUnavailableReason => {
  if (isThermalObservationGap(diag)) return 'needs_observation';
  const reasonCode = diag.reasonCode;
  if (reasonCode === 'objective_invalid_deadline') return 'invalid_deadline';
  if (reasonCode === 'objective_invalid_session') return 'invalid_session';
  if (reasonCode === 'objective_missing_capacity' || reasonCode === 'objective_missing_charge_rate') {
    return 'missing_capacity';
  }
  if (reasonCode === 'objective_device_unmanaged') return 'device_unmanaged';
  if (reasonCode === 'objective_missing_device') return 'missing_device';
  if (reasonCode === 'objective_missing_price_horizon') return 'missing_prices';
  if (reasonCode === 'objective_price_feature_disabled') return 'price_feature_disabled';
  if (reasonCode === 'objective_missing_temperature') return 'missing_reading';
  if (reasonCode === 'objective_waiting_for_car') return 'waiting_for_car';
  if (reasonCode === 'objective_progress_stale') return 'progress_stale';
  return 'unknown';
};

// Mirror the recorder's rule for `energyExpectedKWh`: surface it only when it
// is a finite number distinct from the buffered `energyNeededKWh`, so a UI's
// range collapses to one figure for steady/bootstrap/cold-start devices.
const resolveEnergyExpectedKWh = (diag: DeferredObjectiveDiagnostic): number | null => {
  const expected = diag.energyExpectedKWh;
  if (typeof expected !== 'number' || !Number.isFinite(expected)) return null;
  const rounded = roundKWh(expected);
  const planned = roundKWh((diag.horizonPlan as NonNullable<typeof diag.horizonPlan>).energyNeededKWh);
  return rounded === planned ? null : rounded;
};

// Cost = Σ(planned useful kWh × bucket money price) over the planned buckets.
// Money, not the planning price the plan was allocated on: the saved task's own
// "Estimated cost" (`deadlinePlanHero.ts`) is on `total`, so the preview and the
// task show one figure for one schedule. Iterates the raw planned buckets (not
// the hour-collapsed schedule) so a bucket split at `planningEndMs` still prices
// against its own source bucket. Returns null when nothing is planned or no
// price is available for any planned bucket.
const resolveCostEstimate = (
  horizonPlan: NonNullable<DeferredObjectiveDiagnostic['horizonPlan']>,
  priceHorizon: readonly PriceHorizonEntry[],
): number | null => {
  if (horizonPlan.partialPriceSchedule?.fallbackWindows.length) return null;
  const pricesByBucketId = buildDeferredObjectivePolicyBucketPrices(priceHorizon);
  if (pricesByBucketId.size === 0) return null;
  let cost = 0;
  let pricedAny = false;
  for (const bucket of horizonPlan.plannedBuckets) {
    if (bucket.plannedUsefulEnergyKWh <= 0) continue;
    const price = pricesByBucketId.get(bucket.sourceBucketId);
    if (typeof price !== 'number') return null;
    cost += bucket.plannedUsefulEnergyKWh * price;
    pricedAny = true;
  }
  if (!pricedAny) return null;
  // Round away float-accumulation noise. Cost is currency (kWh × price), not
  // energy, so it does not use `roundKWh`; 4 decimals is finer than any UI
  // would display and keeps the value stable across equivalent allocations.
  return Math.round(cost * COST_ROUNDING_FACTOR) / COST_ROUNDING_FACTOR;
};

const COST_ROUNDING_FACTOR = 10_000;
