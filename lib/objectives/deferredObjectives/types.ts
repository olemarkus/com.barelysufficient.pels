import type { DeadlineBudgetRole } from '../../../packages/shared-domain/src/smartTaskCopy/shortfallCauses';
import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
  DeferredObjectiveChargingContinuity, DeferredObjectivePartialPriceSchedule, DeferredObjectivePlanInterval,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ObjectiveProgressDirection } from '../types';
import type { LowerRankedPower } from './lowerRankedPower';

export type DeferredObjectiveEnforcement = 'soft' | 'hard';

/**
 * `off`: the goal is not room heating. A plan that has not started shows the stretch after its first booking.
 * `continuousHeating.ts` owns the rule.
 */
export type ContinuousHeating = 'off' | 'not_started' | 'started';

export type DeferredObjectiveKind =
  | 'ev_soc'
  | 'energy'
  | 'temperature';

// `currentValue` is the reading in the task's own unit (% for an EV task, °C
// for a temperature task, kWh delivered for an energy task); the diagnostic
// places it in its kind's column. A resolved read always has one; an
// unresolved read has one only when the axis still knows it (an energy task
// paused on its session still knows what it has delivered).
export type DeferredObjectiveProgressResolution = {
  remainingUnits: number;
  progressDirection: ObjectiveProgressDirection;
  currentValue: number;
  reasonCode: null;
} | {
  remainingUnits: 0;
  progressDirection: ObjectiveProgressDirection;
  currentValue: number | null;
  reasonCode:
  | 'objective_invalid_session'
  | 'objective_missing_temperature'
  | 'objective_waiting_for_car'
  | 'objective_progress_stale';
};

export type DeferredObjectiveHorizonStatus =
  | 'at_risk'
  | 'cannot_meet'
  | 'invalid'
  | 'on_track'
  | 'satisfied';

export type DeferredObjectiveHorizonStatusDetail =
  | 'deadline_passed'
  | 'energy_already_met'
  | 'estimate_uncertain'
  | 'feasible_above_floor'
  | 'limited_by_daily_budget'
  | 'invalid_bucket_plan'
  | 'invalid_deadline'
  | 'invalid_energy'
  | 'invalid_now'
  | 'limited_by_higher_priority_task'
  | 'missing_active_step'
  | 'no_bucket_capacity'
  | 'planned_using_deadline_reserve'
  | 'planned_with_margin'
  | 'target_cannot_be_met';

/**
 * What claim a smart task has on the CURRENT hour.
 *
 * Owned by the plan producers: `horizonPlanner` on the fresh allocation and
 * `frozenHorizonPlan` on the mid-hour read of the commitment, both through the one
 * resolver `resolveCurrentHourClaim` (`currentHourClaim.ts`), which is where the
 * semantics and the cause table live.
 *
 * Invariants a caller may rely on:
 * - Exactly one of the two holds per cycle, and it is resolved once. Consumers
 *   (`admission.resolveDecision`, and through its decision
 *   `decorationController.resolveDeferredAvoidDeviceIds`) read it and must not re-derive it from
 *   `currentBucket` or the status. What a claimed hour promises is a
 *   separate fact, `currentBucket.plannedUsefulEnergyKWh` (0 for a booking without
 *   energy), which admission reads to withhold escalation where nothing is promised.
 * - `claimed` ⇒ the task books the hour (possibly at 0 kWh) and the device should be
 *   driven, on whatever capacity is actually free.
 * - `released` ⇒ the task can finish without the hour. The device is stood down in
 *   its configured release posture.
 * - The fresh and frozen producers answer identically for the same settled state:
 *   the frozen path replays the `:58` settle's persisted booking and
 *   `floorShortfallCause` rather than recomputing them from live inputs.
 *
 * Governing note: `notes/deferred-load-objectives/README.md` § "Booking is decided
 * by price, not by forecast room".
 */
export type DeferredObjectiveCurrentHourClaim = 'claimed' | 'released';

export type DeferredObjective = {
  id: string;
  kind: DeferredObjectiveKind;
  enforcement: DeferredObjectiveEnforcement;
  energyNeededKWh: number;
  // Mean-based estimate paired with the buffered `energyNeededKWh`. The
  // difference (`energyNeededKWh − energyExpectedKWh`) is the integrated
  // variance margin (`k·SE`) the producer baked into the plan as a conservative
  // buffer. `resolveStatus` uses it to soften a `cannot_meet` to `at_risk`
  // (`estimate_uncertain`) when the floor's shortfall falls within that margin
  // — i.e. the mean rate would fit and only the buffered padding causes the
  // gap. Optional for backward-compatibility; missing or invalid values
  // collapse the margin to zero so the new branch never fires.
  energyExpectedKWh?: number;
  // Producer-resolved flat boolean (`rescueReplan.ts`): `true` iff every
  // higher-ranked load has a booking or a known maximum-step reserve. The
  // per-bucket room forecast then makes the higher steps as
  // reliable as the min step for that hour. When `true`, `resolveStepForBucket`
  // (`horizonPlanner.ts`) promotes the committed floor from `activeSteps[0]` to
  // the highest step the forecast supports after `lowerRankedReserve`. The
  // persisted commitment is still physical — only the step it commits to changes.
  fullyReserved: boolean;
  // Power the lower-ranked devices keep in each hour while this task may not
  // limit them. A promoted step must leave it, and an hour where it is unknown
  // stays at the min step. The min step never yields to lower ranks, and the
  // bucket's energy cap stays the full forecast room.
  lowerRankedReserve: LowerRankedPower;
  deadlineAtMs: number;
  deadlineMarginMs: number;
  /** Book the latest feasible primary intervals before using the safety reserve. */
  allocationOrder?: 'latest';
  continuousHeating: ContinuousHeating;
};

export type DeferredObjectivePriorityReservation = {
  deviceId: string;
  // Stable claim identity used only to detect topology changes. Useful energy
  // and trimmed interval bounds may drift while the same source bucket remains
  // claimed, so neither belongs in the coordination signature.
  topologyKey: string;
  startsAtMs: number;
  admissionPowerKw: number;
  energySegments: Array<{ startMs: number; endMs: number; plannedKWh: number }>;
} & (
  | { admissionOnly?: never; plannedKWh: number; exemptFromBudget: boolean }
  | { admissionOnly: true; plannedKWh: 0; exemptFromBudget?: never }
);

/**
 * One rung of a device's ladder, as the planner works with it.
 *
 * `usefulPowerKw` is the rate energy lands in the tank/battery/car: the rung's
 * learned power, capped at nameplate, so it sizes bookings and planning speed.
 * `admissionPowerKw` is what the rung may draw from the grid, which is what
 * competes for the hard cap: the rung's NAMEPLATE, the same price the planner's
 * restore admission and startup reserve put on it. Every question that fits a
 * rung into room reads `admissionPowerKw`; every question about energy reads
 * `usefulPowerKw`. For every rung PELS builds, useful is at or below admission,
 * short of it by however far the learned figure trails nameplate.
 *
 * Both are REQUIRED and both are finite and non-negative. That is a producer
 * guarantee, not a hope: `resolveObjectiveSteps` (from a device's profile and
 * calibration view) and `normalizeObjectiveSteps` (from planner input) are the
 * only two ways a step is built, and each resolves `admissionPowerKw`.
 *
 * It was previously optional "for backward-compatible callers". There were none:
 * both producers always set it, so the fallback ran at all five consumer sites and
 * could never fire, while the type still told each consumer it had to handle
 * absence. Consumers read the field directly.
 */
export type DeferredObjectiveStep = {
  id: string;
  usefulPowerKw: number;
  admissionPowerKw: number;
};

/** Only a forecast can justify a higher commitment. Either bound limits energy. */
export type BucketRoom =
  | { kind: 'forecast'; kw: number }
  | { kind: 'capacity'; kw: number }
  | { kind: 'unbounded' };

export type DeferredObjectiveHorizonBucket = {
  id: string;
  // Stable id of the unsplit price/budget bucket. Priority coordination may
  // split one source hour at higher-task reservation boundaries so physical
  // power remains exact within each interval; allocation and persisted claims
  // still use this source id for price joins and topology identity.
  sourceBucketId: string;
  /** The base tariff/forecast span, before reservation and deadline splits.
   * Adjacent spans must retain separate commitment floors even at one price. */
  physicalSpanStartMs?: number;
  startMs: number;
  endMs: number;
  // Raw per-bucket price in the source currency (øre, EUR, eurocent, … — the
  // series carries no unit at this layer; see `buildPriceHorizonFromPeriods`).
  // The SOLE price signal: the allocator fills hours cheapest-first by comparing
  // these prices relatively (currency-invariant band, see `bucketAllocation.ts`)
  // and the live deferral compares them by ratio. A null price sorts last in
  // fill order and cannot be compared for deferral.
  price: number | null;
  maxUsefulEnergyKWh?: number;
  room: BucketRoom;
  // Concurrent DRAW reserved for higher-priority devices in this hour: timed
  // task bookings plus the maximum known steps of higher-ranked devices outside
  // task control. It is the part of the room calculation that is
  // a real rate rather than an hourly average.
  //
  // Kept separate because the two components must be enforced differently. The
  // background term is a forecast AVERAGE (`grossBackgroundKWh / duration`) against
  // an hourly ENERGY allowance, so it bounds how much a device may take, not
  // whether it may run: an hour with 0.86 kW of room holds 0.86 kWh, which a 1.38 kW
  // charger takes in 37 minutes. A higher-priority claim is different in kind — that
  // task really will be drawing that power at the same time — so a rung that does
  // not fit the residual cannot share the hour, and the hour is not the lower task's
  // to plan on. Consumed by `resolveBucketStepCapacityKWh`, which applies the rate
  // test only when this is positive. Optional: absent/zero means no contention.
  higherPriorityAdmissionPowerKw?: number;
  // Higher-priority useful-energy claims retain their actual coverage so a
  // current/deadline-split segment subtracts the overlap after the base hourly
  // budget is prorated, avoiding a second proration of the higher task's kWh.
  higherPriorityEnergyReservations?: ReadonlyArray<{
    startMs: number;
    endMs: number;
    plannedKWh: number;
  }>;
};

/**
 * How the house's enabled power limits bound a smart task's plan, resolved from
 * `PowerLimitSettings` by the policy horizon (`resolveDeferredObjectivePowerLimit`).
 *  - `unlimited`: no power limit is enabled. No hour has a ceiling to forecast,
 *    and live control admits every rung, so a fully reserved task commits its
 *    top rung. This is not "no forecast": nothing is left to verify.
 *  - `limited`: a planning ceiling exists, and each bucket carries its own room.
 *    `admissionCeilingKw` is the grid import target while Grid import limit is
 *    on in a home with no solar production. That limit is instantaneous: with
 *    nothing exporting, live admission never lets a rung drawing above it run,
 *    so the plan books no such rung. `null` with Capacity limit alone, an hourly
 *    average that bounds energy, not any one rung, and `null` in a home with
 *    solar production: live admission spends signed net headroom, so export can
 *    let a rung above the target run, and with no per-hour solar forecast the
 *    plan keeps the whole ladder and leaves that rung to live admission.
 */
export type DeferredObjectivePowerLimit =
  | { kind: 'unlimited' }
  | { kind: 'limited'; admissionCeilingKw: number | null };

export type DeferredObjectiveHorizonInput = {
  nowMs: number;
  objective: DeferredObjective;
  steps: DeferredObjectiveStep[];
  buckets: DeferredObjectiveHorizonBucket[];
  powerLimit: DeferredObjectivePowerLimit;
  // An active zero-hour commitment remains distinct from a fresh allocation.
  // The producer resolves commitment presence before entering the horizon engine.
  commitment:
    | { kind: 'uncommitted' }
    | { kind: 'committed'; hours: DeferredObjectiveCommittedInterval[] };
};

export type DeferredObjectiveCommittedInterval = Pick<
  DeferredObjectivePlanInterval, 'startsAtMs' | 'endsAtMs' | 'coversFromMs' | 'plannedKWh' | 'keepCharging'
>;

// A bucket as the allocator leaves it: its energy, before the plan decides which
// hours it books.
export type DeferredObjectiveAllocatedBucket = {
  id: string;
  sourceBucketId: string;
  physicalSpanStartMs?: number;
  startMs: number;
  endMs: number;
  durationHours: number;
  // Raw per-bucket price carried through from the horizon bucket. Drives the
  // cheapest-first fill order and the relative price comparison. `null`
  // when the source had no price.
  price: number | null;
  reserve: boolean;
  current: boolean;
  usefulEnergyCapacityKWh: number;
  plannedUsefulEnergyKWh: number;
  plannedAdmissionPowerKw?: number;
  /** The step the allocator selected for this interval, even when unbooked. */
  availableStepId?: string;
};

export type DeferredObjectivePlannedBucket = DeferredObjectiveAllocatedBucket & {
  // A chosen continuous charging run does not yield solely for cheaper prices.
  keepCharging: boolean;
  // The plan books this hour. Distinct from its energy: an hour
  // the plan wants on price, or needs because the task falls short, but the
  // forecast left no room for is booked at 0 kWh. It promises nothing, but the
  // task claims it and runs there if capacity turns out to be free.
  booked: boolean;
};

export type DeferredObjectiveCurrentBucketPlan = {
  keepCharging: boolean;
  bucketId: string;
  sourceBucketId: string;
  plannedUsefulEnergyKWh: number;
  booked: boolean;
  expectedStepId: string | null;
  /** End of this live claim, including a draw window inside a saved price interval. */
  authorityEndsAtMs?: number;
};

export type DeferredObjectiveHorizonPlan = {
  objectiveId: string;
  kind: DeferredObjectiveKind;
  enforcement: DeferredObjectiveEnforcement;
  status: DeferredObjectiveHorizonStatus;
  statusDetail: DeferredObjectiveHorizonStatusDetail;
  horizonStartMs: number;
  horizonEndMs: number;
  planningEndMs: number;
  deadlineMarginMs: number;
  energyNeededKWh: number;
  plannedUsefulEnergyKWh: number;
  unplannedUsefulEnergyKWh: number;
  currentBucket: DeferredObjectiveCurrentBucketPlan | null;
  plannedBuckets: DeferredObjectivePlannedBucket[];
  usesDeadlineReserve: boolean;
  // The soft daily budget had a hand in this shortfall: with the per-bucket cap
  // lifted, the climbed-band allocation places strictly more energy. Measured
  // between two CLIMBED allocations so the ladder's own contribution is not
  // credited to the budget; not a claim about the floor plan. It says nothing about whether the
  // target is reachable — when lifting the cap CLOSES the gap the status is
  // already `limited_by_daily_budget`, and when it does not the status stays
  // honestly `target_cannot_be_met`. This is the missing half of that second
  // case: the shortfall is not purely physical, so the surface can name the
  // budget and offer the permission that would actually free the device.
  budgetContributedToShortfall: boolean;
  // Far edge of the AVAILABLE price data this plan was computed against, in epoch
  // ms — the end of the last published price hour that overlaps `[nowMs,
  // deadlineAtMs)` (i.e. `max(priceHorizonEntry.startMs) + 1h`, NOT re-clamped to
  // the deadline beyond the window the price layer already applies). This is the
  // authoritative "prices were valid through" watermark the active-plan recorder
  // compares across revisions to decide whether a later revision genuinely
  // consumed a fresher price publication (`prices_revised`) versus an internal
  // schedule reshuffle (`schedule_revised`). It deliberately does NOT come from
  // `plannedBuckets` (those are deadline-clamped allocator output and saturate at
  // the deadline once a plan is committed, so they can never advance — the
  // original `schedule_revised` mislabel). `null`/absent when no price horizon
  // backed this plan (frozen mid-hour read, prices missing, or price optimization
  // off); the recorder then carries the previous revision's watermark forward
  // (falling back to the legacy bucket-end value only when there is none) rather
  // than resetting it. Optional/back-compat: legacy diagnostics omit it.
  pricesAvailableUpToMs?: number | null;
  partialPriceSchedule?: DeferredObjectivePartialPriceSchedule;
  runsOnAvailablePower?: true;
  // Settled at allocation and replayed even if the live feasibility changes.
  floorShortfallCause: DeferredObjectiveActivePlanFloorShortfallCause;
  budgetRole: DeadlineBudgetRole;
  claimReason: 'booked_with_energy' | 'booked_without_energy' | 'booked_continuous' | 'unbooked'
    | 'shortfall' | 'waiting_for_prices' | 'price_fallback' | 'departure_interim' | 'departure_tail'
    | 'cheaper_periods' | 'deadline_recovery';
  currentHourClaim: DeferredObjectiveCurrentHourClaim;
  // This plan is a frozen mid-hour projection of the PERSISTED commitment — the
  // allocator did not run (see `buildFrozenHorizonPlan`). It carries no new
  // allocation to settle: its `statusDetail` is a representative placeholder
  // (`FROZEN_STATUS_DETAIL`) and its buckets carry none of the persisted
  // per-hour control stamps, so the active-plan recorder never writes a replan
  // revision from it (`isFrozenServedDiagnostic` gates the settle). Fresh
  // (allocator-run) plans omit it. Optional/back-compat: absent ⇒ fresh.
  frozenRead?: true;
  departureTail?: import('../../../packages/contracts/src/deferredObjectiveActivePlans').DeferredObjectiveDepartureTail;
  chargingContinuity?: DeferredObjectiveChargingContinuity;
  // Later, meaningfully cheaper booked periods cover the remaining need, so the
  // task gave up the current one (`withCurrentPeriodNeed`).
  coveredByCheaperPeriods?: true;
  departureHold?: 'interim' | 'waiting';
  maximumStepId?: string;
  /** The power of `maximumStepId`, set where a dear period keeps the device to its booked step. */
  maximumStepPowerW?: number;
  /** Room heating has started, so a period booked at 0 kWh keeps the target (`continuousHeating.ts`). */
  heatingStarted?: true;
};
