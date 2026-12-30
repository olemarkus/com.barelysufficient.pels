import {
  allocationPolicy,
  ENERGY_EPSILON_KWH,
  prepareAllocation,
  normalizeHorizonBuckets,
  type BucketAllocationResult,
  type NormalizedBucket,
  type StepBucket,
  type StepForBucket,
} from './bucketAllocation';
import {
  getActiveObjectiveSteps,
  normalizeObjectiveSteps,
  resolveHighestStepWithinHeadroom,
  selectMinimumStepForEnergy,
} from './stepSelection';

import { bookContinuousHeating } from './continuousHeating';
import { finalizeHorizonPlan, needsEveryHour } from './currentHourClaim';
import type {
  ContinuousHeating,
  DeferredObjectiveCurrentBucketPlan,
  DeferredObjectiveHorizonInput,
  DeferredObjectiveHorizonPlan,
  DeferredObjectiveHorizonStatus,
  DeferredObjectiveHorizonStatusDetail,
  DeferredObjectivePlannedBucket,
  DeferredObjectivePowerLimit,
  DeferredObjectiveStep,
} from './types';

type NonEmptyObjectiveSteps = [DeferredObjectiveStep, ...DeferredObjectiveStep[]];

// Top rung of a non-empty ladder. The tuple guarantees the head exists but not
// the tail read, so a single-rung ladder falls back to the head — which IS its
// top rung.
const topObjectiveStep = (steps: NonEmptyObjectiveSteps): DeferredObjectiveStep => (
  steps.at(-1) ?? steps[0]
);

// The rungs live admission can let run under the house's power limits. Only an
// instantaneous ceiling (the grid import target) removes rungs; order is kept.
export const admitUnderPowerLimit = (
  steps: DeferredObjectiveStep[],
  powerLimit: DeferredObjectivePowerLimit,
): DeferredObjectiveStep[] => {
  if (powerLimit.kind === 'unlimited' || powerLimit.admissionCeilingKw === null) return steps;
  const ceilingKw = powerLimit.admissionCeilingKw;
  return steps.filter((step) => step.admissionPowerKw <= ceilingKw);
};

export const planDeferredObjectiveHorizon = (
  input: DeferredObjectiveHorizonInput,
): DeferredObjectiveHorizonPlan => {
  const epsilonKWh = ENERGY_EPSILON_KWH;
  const energyNeededKWh = normalizeEnergyNeededKWh(input.objective.energyNeededKWh);
  const varianceMarginKWh = normalizeVarianceMarginKWh(
    input.objective.energyExpectedKWh,
    energyNeededKWh,
  );
  const invalidDetail = resolveInvalidDetail(input.nowMs, input.objective.deadlineAtMs, energyNeededKWh);
  if (invalidDetail) {
    return buildEmptyPlan(input, energyNeededKWh, 'invalid', invalidDetail);
  }
  if (energyNeededKWh <= epsilonKWh) {
    return buildSatisfiedPlan(input, energyNeededKWh, input.objective.continuousHeating, input.nowMs);
  }
  if (input.objective.deadlineAtMs <= input.nowMs) {
    return buildEmptyPlan(input, energyNeededKWh, 'cannot_meet', 'deadline_passed');
  }

  const steps = normalizeObjectiveSteps(input.steps);
  const deviceSteps = getActiveObjectiveSteps(steps);
  if (!hasObjectiveSteps(deviceSteps)) {
    return buildEmptyPlan(input, energyNeededKWh, 'invalid', 'missing_active_step');
  }
  // The ladder the plan books from is the rungs live admission can let run: under
  // a grid import limit a rung above its target never does
  // (`DeferredObjectivePowerLimit`). Capacity alone bounds energy, not rungs, so a
  // capacity-only home keeps its whole ladder.
  const activeSteps = admitUnderPowerLimit(deviceSteps, input.powerLimit);
  if (!hasObjectiveSteps(activeSteps)) {
    return buildEmptyPlan(input, energyNeededKWh, 'cannot_meet', 'no_bucket_capacity');
  }

  const buckets = normalizeHorizonBuckets(
    input.nowMs, input.objective.deadlineAtMs, input.objective.deadlineMarginMs, input.buckets,
  );
  if (buckets.length === 0) {
    return buildEmptyPlan(input, energyNeededKWh, 'cannot_meet', 'no_bucket_capacity');
  }

  const policy = allocationPolicy(input.objective);
  const allocate = prepareAllocation(buckets, input.commitment, policy, energyNeededKWh);
  const floor: StepForBucket = (bucket) => resolveStepForBucket(bucket, activeSteps, input.objective, input.powerLimit);
  const allocation = allocate(floor);
  const feasibility = resolveFeasibility(allocation, activeSteps, buckets, floor, allocate);
  const status = resolveStatus(allocation, feasibility, varianceMarginKWh);
  const { deadlineMarginMs, continuousHeating } = input.objective;
  const bookings = bookContinuousHeating(
    policy.book(allocation.plannedBuckets, status.floorShortfallCause),
    continuousHeating, !needsEveryHour(status.floorShortfallCause),
  );
  const plannedBuckets = bookings.map((bucket) => ({ ...bucket, keepCharging: false }));

  return finalizeHorizonPlan({
    objectiveId: input.objective.id,
    kind: input.objective.kind,
    enforcement: input.objective.enforcement,
    ...status,
    horizonStartMs: input.nowMs,
    horizonEndMs: input.objective.deadlineAtMs,
    planningEndMs: resolvePlanningEndMs(input.nowMs, input.objective.deadlineAtMs, deadlineMarginMs),
    deadlineMarginMs,
    energyNeededKWh,
    plannedUsefulEnergyKWh: allocation.plannedUsefulEnergyKWh,
    unplannedUsefulEnergyKWh: allocation.unplannedUsefulEnergyKWh,
    budgetContributedToShortfall: feasibility === 'budget_only' || feasibility === 'budget_contributes',
    currentBucket: resolveCurrentBucketPlan(plannedBuckets, steps, ENERGY_EPSILON_KWH),
    plannedBuckets,
    usesDeadlineReserve: allocation.usesDeadlineReserve,
    ...policy.hold,
    ...(continuousHeating === 'started' ? { heatingStarted: true as const } : {}),
  });
};

// Every other draw must be accounted for before promising more than the floor.
// A home without a power limit can commit its top rung even without a forecast.
export const resolveStepForBucket = (
  bucket: StepBucket,
  activeSteps: NonEmptyObjectiveSteps,
  objective: Pick<DeferredObjectiveHorizonInput['objective'], 'fullyReserved' | 'lowerRankedReserve'>,
  powerLimit: DeferredObjectivePowerLimit,
): DeferredObjectiveStep => {
  if (!objective.fullyReserved || activeSteps.length === 1) return activeSteps[0];
  const reserveKw = objective.lowerRankedReserve(bucket.startMs);
  if (reserveKw === null) return activeSteps[0];
  if (powerLimit.kind === 'unlimited') return topObjectiveStep(activeSteps);
  return resolveHighestStepWithinHeadroom(activeSteps, bucket.room, activeSteps[0], reserveKw);
};

type Feasibility = 'floor' | 'climb' | 'budget_only' | 'budget_contributes' | 'insufficient';

const resolveFeasibility = (
  allocation: BucketAllocationResult,
  steps: NonEmptyObjectiveSteps,
  buckets: NormalizedBucket[],
  floor: StepForBucket,
  allocate: ReturnType<typeof prepareAllocation>,
): Feasibility => {
  if (allocation.unplannedUsefulEnergyKWh <= ENERGY_EPSILON_KWH) return 'floor';
  const top = topObjectiveStep(steps);
  const climb: StepForBucket = ({ room }) => resolveHighestStepWithinHeadroom(steps, room, top);
  const canClimb = buckets.some((bucket) => climb(bucket).usefulPowerKw > floor(bucket).usefulPowerKw);
  const capped = canClimb ? allocate(climb) : allocation;
  if (capped.unplannedUsefulEnergyKWh <= ENERGY_EPSILON_KWH) return 'climb';

  // Lift only the budget. The physical limit and higher priority claims
  // still bind even when the ladder has only one step.
  const uncapped = allocate(climb, 'lifted');
  if (uncapped.unplannedUsefulEnergyKWh <= ENERGY_EPSILON_KWH) return 'budget_only';
  return uncapped.unplannedUsefulEnergyKWh + ENERGY_EPSILON_KWH < capped.unplannedUsefulEnergyKWh
    ? 'budget_contributes' : 'insufficient';
};

export const resolveCurrentBucketPlan = (
  plannedBuckets: DeferredObjectivePlannedBucket[],
  steps: DeferredObjectiveStep[],
  epsilonKWh: number,
): DeferredObjectiveCurrentBucketPlan | null => {
  const currentBucket = plannedBuckets.find((bucket) => bucket.current) ?? null;
  if (!currentBucket) return null;
  const requestedStep = selectMinimumStepForEnergy(
    steps,
    currentBucket.plannedUsefulEnergyKWh,
    currentBucket.durationHours,
    epsilonKWh,
  );
  return {
    keepCharging: currentBucket.keepCharging,
    bucketId: currentBucket.id,
    sourceBucketId: currentBucket.sourceBucketId,
    plannedUsefulEnergyKWh: currentBucket.plannedUsefulEnergyKWh,
    booked: currentBucket.booked,
    expectedStepId: requestedStep?.id ?? null,
    authorityEndsAtMs: currentBucket.endMs,
  };
};

const resolveStatus = (
  allocation: BucketAllocationResult,
  feasibility: Feasibility,
  varianceMarginKWh: number,
): Pick<DeferredObjectiveHorizonPlan, 'status' | 'statusDetail' | 'floorShortfallCause'> => {
  if (feasibility !== 'floor') {
    // The guaranteed floor cannot fit the target. Only call it impossible when
    // climbing to a higher step would not fit it either; otherwise the device
    // can likely finish by climbing, which is `at_risk`, not a flat miss.
    if (feasibility === 'climb') {
      return { status: 'at_risk', statusDetail: 'feasible_above_floor', floorShortfallCause: 'step_power' };
    }
    // The same energy fits once the per-bucket daily-budget cap is lifted: the
    // soft daily budget is the binding constraint, not physical capacity/time.
    // Surface it as recoverable `at_risk` (the user can lower the daily budget
    // or exempt the task) rather than a physical `cannot_meet`.
    if (feasibility === 'budget_only') {
      return { status: 'at_risk', statusDetail: 'limited_by_daily_budget', floorShortfallCause: 'budget' };
    }
    // The shortfall fits within the producer's variance margin (the integrated
    // `k·SE` buffer baked into `energyNeededKWh` on top of the mean-based
    // `energyExpectedKWh`). That means the *mean* rate would fit and only the
    // conservative padding causes the gap — the estimate is uncertain, not the
    // physics. Soften to `at_risk` so users aren't told "Cannot finish" purely
    // because of an estimator buffer. The margin is itself confidence-aware (it
    // scales with the band-residual SE from Step 2), so a high-confidence run
    // has a small margin and this branch fires only on a correspondingly small
    // shortfall.
    if (
      varianceMarginKWh > ENERGY_EPSILON_KWH
      && allocation.unplannedUsefulEnergyKWh <= varianceMarginKWh + ENERGY_EPSILON_KWH
    ) {
      return { status: 'at_risk', statusDetail: 'estimate_uncertain', floorShortfallCause: 'estimate' };
    }
    return { status: 'cannot_meet', statusDetail: 'target_cannot_be_met', floorShortfallCause: 'time_capacity' };
  }
  if (allocation.usesDeadlineReserve) {
    return { status: 'at_risk', statusDetail: 'planned_using_deadline_reserve', floorShortfallCause: 'none' };
  }
  return { status: 'on_track', statusDetail: 'planned_with_margin', floorShortfallCause: 'none' };
};

type EmptyPlanInput = Pick<DeferredObjectiveHorizonInput, 'nowMs'> & {
  objective: Pick<DeferredObjectiveHorizonInput['objective'],
    'id' | 'kind' | 'enforcement' | 'deadlineAtMs' | 'deadlineMarginMs'>;
};

/**
 * A met target needs no energy, so it has nothing to pause for: room heating
 * that has started keeps it to the deadline in one 0 kWh booking. A booking
 * from the goal's own start keeps hourly replans from revising a plan that has
 * not changed.
 */
export const buildSatisfiedPlan = (
  input: EmptyPlanInput, energyNeededKWh: number, heating: ContinuousHeating, startMs: number,
): DeferredObjectiveHorizonPlan => {
  const empty = buildEmptyPlan(input, energyNeededKWh, 'satisfied', 'energy_already_met');
  const { nowMs, objective: { deadlineAtMs: endMs } } = input;
  if (heating !== 'started' || endMs <= nowMs) return empty;
  const plannedBuckets: DeferredObjectivePlannedBucket[] = [{
    id: 'keep-warm', sourceBucketId: 'keep-warm', startMs, endMs, durationHours: (endMs - startMs) / 3_600_000,
    price: null, reserve: false, current: true, usefulEnergyCapacityKWh: 0, plannedUsefulEnergyKWh: 0,
    booked: true, keepCharging: false,
  }];
  return finalizeHorizonPlan({
    ...empty, heatingStarted: true, plannedBuckets,
    currentBucket: resolveCurrentBucketPlan(plannedBuckets, [], ENERGY_EPSILON_KWH),
  });
};

const buildEmptyPlan = (
  input: EmptyPlanInput,
  energyNeededKWh: number,
  status: DeferredObjectiveHorizonStatus,
  statusDetail: DeferredObjectiveHorizonStatusDetail,
): DeferredObjectiveHorizonPlan => {
  const { deadlineMarginMs } = input.objective;
  return finalizeHorizonPlan({
    objectiveId: input.objective.id,
    kind: input.objective.kind,
    enforcement: input.objective.enforcement,
    status,
    statusDetail,
    budgetContributedToShortfall: false,
    horizonStartMs: input.nowMs,
    horizonEndMs: input.objective.deadlineAtMs,
    planningEndMs: resolvePlanningEndMs(input.nowMs, input.objective.deadlineAtMs, deadlineMarginMs),
    deadlineMarginMs,
    energyNeededKWh,
    plannedUsefulEnergyKWh: 0,
    unplannedUsefulEnergyKWh: status === 'satisfied' ? 0 : energyNeededKWh,
    currentBucket: null,
    plannedBuckets: [],
    usesDeadlineReserve: false,
    floorShortfallCause: 'none',
  });
};

const resolveInvalidDetail = (
  nowMs: number,
  deadlineAtMs: number,
  energyNeededKWh: number,
): DeferredObjectiveHorizonStatusDetail | null => {
  if (!Number.isFinite(nowMs)) return 'invalid_now';
  if (!Number.isFinite(deadlineAtMs)) return 'invalid_deadline';
  if (!Number.isFinite(energyNeededKWh)) return 'invalid_energy';
  return null;
};

const normalizeEnergyNeededKWh = (energyNeededKWh: number): number => {
  if (!Number.isFinite(energyNeededKWh)) return Number.NaN;
  return Math.max(0, energyNeededKWh);
};

// Width of the producer's variance buffer (`energyNeededKWh − energyExpectedKWh`,
// the integrated `k·SE`). Clamped at 0 when the expected estimate is missing or
// not strictly less than the buffered need, so legacy callers / high-confidence
// runs collapse the `estimate_uncertain` branch and behave exactly as before.
const normalizeVarianceMarginKWh = (
  energyExpectedKWh: number | undefined,
  energyNeededKWh: number,
): number => {
  if (typeof energyExpectedKWh !== 'number' || !Number.isFinite(energyExpectedKWh)) return 0;
  return Math.max(0, energyNeededKWh - energyExpectedKWh);
};

export const hasObjectiveSteps = (
  steps: DeferredObjectiveStep[],
): steps is NonEmptyObjectiveSteps => steps.length > 0;

const resolvePlanningEndMs = (
  nowMs: number,
  deadlineAtMs: number,
  deadlineMarginMs: number,
): number => {
  if (!Number.isFinite(nowMs) || !Number.isFinite(deadlineAtMs)) return Number.NaN;
  return Math.max(nowMs, deadlineAtMs - deadlineMarginMs);
};
