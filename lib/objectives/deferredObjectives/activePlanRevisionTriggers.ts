/**
 * Whether a settled active plan must be revised this cycle: the predicates the
 * recorder asks before it writes a replan revision, and the learned-rate
 * baseline that the `measured_deviation` trigger compares against. Each one is
 * a pure read of the recorded plan and the cycle's diagnostic; the recorder
 * owns the settle gate and the write itself.
 */
import { sameTaskAllocationContext } from './taskCapacityContext';
import type { DeferredObjectiveHorizonPlan } from './types';
import type {
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
  DeferredObjectivePartialPriceSchedule,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { revisionShortfall } from './floorShortfallCause';
import { hasPartialPriceHorizonAdvanced } from './replanReason';
import type { ActivePlanObservation } from './diagnosticTypes';
import { sameDeviceAllocation, type RecordedDevicePlan } from './deviceCommitment';
import type { ObjectiveSignatureDiff } from './activePlanSignature';
import { reportedPlanStatus } from './activePlanRevisionBuild';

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
export const isFrozenServedDiagnostic = (diag: ActivePlanObservation): boolean => (
  diag.evaluation.planning.kind === 'allocated' && diag.evaluation.planning.plan.frozenRead === true
);

export const hasImmediateRevisionTrigger = (
  current: DeferredObjectiveActivePlanV1,
  diag: ActivePlanObservation,
  sigDiff: ObjectiveSignatureDiff,
): boolean => sigDiff.changed
  || !sameTaskAllocationContext(current.latest?.allocationContext, diag.allocationContext)
  || hasPartialPriceHorizonAdvanced(current.latest, diag.evaluation);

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
  diag: ActivePlanObservation,
): boolean => {
  const shortfall = revisionShortfall(horizonPlan);
  return diag.heatingDeliveryRateChanged === true
    || (diag.learnedHeatingDeliveryKw !== undefined
      && (latest.learnedHeatingDeliveryKw === undefined
        || diag.learnedHeatingDeliveryKw < latest.learnedHeatingDeliveryKw))
    || latest.planStatus !== reportedPlanStatus(diag, horizonPlan)
    || hasFallbackTimingChanged(latest.partialPriceSchedule, horizonPlan.partialPriceSchedule)
    || (latest.floorShortfallCause ?? 'none') !== horizonPlan.floorShortfallCause
    || (latest.budgetContributedToShortfall === true) !== (shortfall.budgetContributedToShortfall === true);
};

export const resolveSourceTransition = (params: {
  latest: DeferredObjectiveActivePlanRevisionV1;
  diag: ActivePlanObservation;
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
export const resolveLearnedRateKwh = (diag: ActivePlanObservation): number | null => {
  if (diag.kwhPerUnitSource !== 'learned') return null;
  // Use the sample-driven global mean, NOT `kWhPerUnitBanded`:
  // those are the banded average over the remaining interval and shift as the
  // task crosses bands even with no new samples, which would fire spurious
  // deviations during normal progress. The global mean only moves on real
  // rate drift. See `ActivePlanObservation.kwhPerUnitLearnedMean`.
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
  diag: ActivePlanObservation,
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
  diag: ActivePlanObservation,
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

export function allocationChangedSince(
  record: RecordedDevicePlan | undefined, diagnostic: ActivePlanObservation,
): boolean {
  return diagnostic.allocation !== undefined && !sameDeviceAllocation(record?.authority, diagnostic.allocation);
}
