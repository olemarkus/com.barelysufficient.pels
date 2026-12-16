import type { PriceHorizonEntry } from '../../../packages/planner-types/src/priceHorizon';
import type { DeferredObjectivePlanInterval } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { hasPlannedEnergy } from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import { resolveCurrentBucketPlan } from './horizonPlanner';
import { needsEveryHour, resolveCurrentHourBooking, resolveCurrentHourClaim } from './currentHourClaim';
import { resolveFloorShortfallCause } from './floorShortfallCause';
import { buildDeferredObjectivePolicyBucketPrices } from './policyHorizon';
import { getActiveObjectiveSteps, normalizeObjectiveSteps } from './stepSelection';
import type { ChargingContinuityAllowance } from './priorityAllocation';
import type { DeferredObjectiveHorizonPlan, DeferredObjectivePlannedBucket, DeferredObjectiveStep } from './types';

const ENERGY_EPSILON_KWH = 0.001;
const ROUNDING_EPSILON = 1e-9;

type ChargingRun = { first: number; last: number };
type PlanCost = { money: number; planning: number };
type PricedBucket = DeferredObjectivePlannedBucket & { moneyPrice: number; price: number };
/** Buckets the saved plan has energy in: a later join may add to them, never take from them. */
type SavedBucketIds = ReadonlySet<string>;
type JoinCandidate = { first: number; span: PricedBucket[]; cost: PlanCost };

const chargingRuns = (buckets: readonly DeferredObjectivePlannedBucket[]): ChargingRun[] => {
  const runs: ChargingRun[] = [];
  /* eslint-disable functional/immutable-data -- Local run accumulator. */
  for (const [index, bucket] of buckets.entries()) {
    if (bucket.plannedUsefulEnergyKWh <= 0) continue;
    const previous = runs.at(-1);
    if (previous && previous.last === index - 1 && buckets[previous.last]?.endMs === bucket.startMs) {
      previous.last = index;
    } else {
      runs.push({ first: index, last: index });
    }
  }
  /* eslint-enable functional/immutable-data */
  return runs;
};

const energyBooked = (buckets: readonly DeferredObjectivePlannedBucket[]): number => buckets.reduce(
  (sum, bucket) => sum + bucket.plannedUsefulEnergyKWh, 0,
);

const planCost = (
  buckets: readonly DeferredObjectivePlannedBucket[],
  moneyPrices: ReadonlyMap<string, number>,
): PlanCost | undefined => {
  let money = 0;
  let planning = 0;
  for (const bucket of buckets) {
    if (bucket.plannedUsefulEnergyKWh <= 0) continue;
    const moneyPrice = moneyPrices.get(bucket.sourceBucketId);
    if (moneyPrice === undefined || bucket.price === null) return undefined;
    money += bucket.plannedUsefulEnergyKWh * moneyPrice;
    planning += bucket.plannedUsefulEnergyKWh * bucket.price;
  }
  return { money, planning };
};

const pricedSpanCost = (span: readonly PricedBucket[]): PlanCost => ({
  money: span.reduce((sum, bucket) => sum + bucket.plannedUsefulEnergyKWh * bucket.moneyPrice, 0),
  planning: span.reduce((sum, bucket) => sum + bucket.plannedUsefulEnergyKWh * bucket.price, 0),
});

const withinCostBound = (candidate: number, baseline: number, allowance: number): boolean => (
  candidate <= baseline + allowance
    + ROUNDING_EPSILON * Math.max(Math.abs(baseline), Math.abs(candidate))
);

const pricedSpan = (
  buckets: readonly DeferredObjectivePlannedBucket[],
  moneyPrices: ReadonlyMap<string, number>,
): PricedBucket[] | undefined => {
  const span = buckets.flatMap((bucket, index): PricedBucket[] => {
    const moneyPrice = moneyPrices.get(bucket.sourceBucketId);
    if (bucket.reserve || (index > 0 && bucket.startMs !== buckets[index - 1]?.endMs)
      || moneyPrice === undefined || bucket.price === null) return [];
    return [{ ...bucket, moneyPrice, price: bucket.price }];
  });
  return span.length === buckets.length ? span : undefined;
};

const fullStepEnergy = (bucket: PricedBucket, step: DeferredObjectiveStep): number => {
  const neededKWh = step.usefulPowerKw * bucket.durationHours;
  return bucket.availableStepId === step.id && neededKWh <= bucket.usefulEnergyCapacityKWh + ROUNDING_EPSILON
    ? neededKWh : 0;
};

const bookEnergy = (bucket: PricedBucket, admissionPowerKw: number | undefined, plannedKWh: number): PricedBucket => ({
  ...bucket,
  plannedUsefulEnergyKWh: plannedKWh,
  plannedAdmissionPowerKw: plannedKWh > 0 ? admissionPowerKw : 0,
  booked: plannedKWh > 0,
  keepCharging: plannedKWh > 0,
});

const bridgeRuns = (
  span: readonly PricedBucket[],
  leftLength: number,
  rightStart: number,
  step: DeferredObjectiveStep,
): PricedBucket[] | undefined => {
  if (span.slice(leftLength).some((bucket) => bucket.current)) return undefined;
  const gap = span.slice(leftLength, rightStart);
  const gapEnergy = gap.map((bucket) => fullStepEnergy(bucket, step));
  if (gapEnergy.length === 0 || gapEnergy.some((kWh) => kWh === 0)) return undefined;

  const left = span.slice(0, leftLength);
  const right = span.slice(rightStart);
  if ([...left, ...right].some((bucket) => bucket.availableStepId !== step.id)) {
    return undefined;
  }

  // Fill the gap and reclaim its energy from the donor run's end.
  let remaining = energyBooked(right) - gapEnergy.reduce((sum, kWh) => sum + kWh, 0);
  if (remaining < -ROUNDING_EPSILON) return undefined;
  return [
    ...left.map((bucket) => ({ ...bucket, keepCharging: true })),
    ...gap.map((bucket, index) => bookEnergy(bucket, step.admissionPowerKw, gapEnergy[index] ?? 0)),
    ...right.map((bucket) => {
      const plannedKWh = remaining > ROUNDING_EPSILON ? Math.min(remaining, bucket.plannedUsefulEnergyKWh) : 0;
      remaining -= plannedKWh;
      return bookEnergy(bucket, bucket.plannedAdmissionPowerKw, plannedKWh);
    }),
  ];
};

const slideRun = (
  span: readonly PricedBucket[],
  offset: number,
  energyKWh: number,
  step: DeferredObjectiveStep,
): PricedBucket[] | undefined => {
  let remaining = energyKWh;
  const candidate: PricedBucket[] = [];
  for (const [index, bucket] of span.entries()) {
    if (index < offset || remaining <= ROUNDING_EPSILON) {
      // eslint-disable-next-line functional/immutable-data -- Local candidate accumulator.
      candidate.push(bucket.plannedUsefulEnergyKWh > 0 ? bookEnergy(bucket, 0, 0) : bucket);
      continue;
    }
    const capacity = fullStepEnergy(bucket, step);
    if (capacity <= 0) return undefined;
    const plannedKWh = Math.min(remaining, capacity);
    remaining -= plannedKWh;
    // eslint-disable-next-line functional/immutable-data -- Local candidate accumulator.
    candidate.push(bookEnergy(bucket, step.admissionPowerKw, plannedKWh));
  }
  return remaining <= ROUNDING_EPSILON ? candidate : undefined;
};

function* spanJoins(
  span: readonly PricedBucket[],
  leftLength: number,
  rightStart: number,
  steps: ReadonlyMap<string, DeferredObjectiveStep>,
  saved: SavedBucketIds,
): Generator<PricedBucket[]> {
  const bridgeStep = steps.get(span[0]?.availableStepId ?? '');
  const bridge = bridgeStep && bridgeRuns(span, leftLength, rightStart, bridgeStep);
  if (bridge) yield bridge;
  // A run in progress stays where it is; only energy added to its plan can move up to its end.
  const startsNow = span.some((bucket) => bucket.current);
  if (startsNow && saved.size === 0) return;
  const energyKWh = energyBooked(span);
  for (const [offset, bucket] of span.entries()) {
    if (startsNow && offset > 0) return;
    const step = steps.get(bucket.availableStepId ?? '');
    const slide = step && slideRun(span, offset, energyKWh, step);
    if (slide) yield slide;
  }
}

const keepsSavedBookings = (
  original: readonly PricedBucket[], candidate: readonly PricedBucket[], saved: SavedBucketIds,
): boolean => original.every((bucket, index) => {
  const changeKWh = (candidate[index]?.plannedUsefulEnergyKWh ?? 0) - bucket.plannedUsefulEnergyKWh;
  if (bucket.current) return Math.abs(changeKWh) <= ROUNDING_EPSILON;
  return !saved.has(bucket.id) || changeKWh >= -ROUNDING_EPSILON;
});

function* joinCandidates(
  buckets: readonly DeferredObjectivePlannedBucket[],
  steps: ReadonlyMap<string, DeferredObjectiveStep>,
  moneyPrices: ReadonlyMap<string, number>,
  fixedRunStartMs: number,
  saved: SavedBucketIds,
): Generator<Omit<JoinCandidate, 'cost'> & { previous: PlanCost }> {
  const runs = chargingRuns(buckets);
  for (const [index, left] of runs.entries()) {
    const right = runs[index + 1];
    if (!right) return;
    const original = pricedSpan(buckets.slice(left.first, right.last + 1), moneyPrices);
    if (!original) continue;
    const previous = pricedSpanCost(original);
    for (const span of spanJoins(original, left.last - left.first + 1, right.first - left.first, steps, saved)) {
      if (!keepsSavedBookings(original, span, saved)) continue;
      // A join must remove a break from the whole schedule. Moving the gap
      // to the edge of a fixed tail already touching the main run removes none.
      if (original.at(-1)?.endMs === fixedRunStartMs && span.at(-1)?.plannedUsefulEnergyKWh === 0) continue;
      yield { first: left.first, span, previous };
    }
  }
}

const comparePrice = (left: number, right: number): number => (
  Math.abs(left - right) <= ROUNDING_EPSILON * Math.max(Math.abs(left), Math.abs(right)) ? 0 : left - right
);

const compareCandidate = (left: JoinCandidate, right: JoinCandidate): number => (
  comparePrice(left.cost.planning, right.cost.planning)
  || comparePrice(left.cost.money, right.cost.money)
  || (left.span.find((bucket) => bucket.keepCharging)?.startMs ?? 0)
    - (right.span.find((bucket) => bucket.keepCharging)?.startMs ?? 0)
);

const findImprovement = (
  candidates: ReturnType<typeof joinCandidates>,
  current: PlanCost,
  baseline: PlanCost,
  allowance: number,
): JoinCandidate | undefined => {
  let best: JoinCandidate | undefined;
  for (const { first, span, previous } of candidates) {
    const next = pricedSpanCost(span);
    const cost = {
      money: current.money + (next.money - previous.money),
      planning: current.planning + (next.planning - previous.planning),
    };
    if (!withinCostBound(cost.money, baseline.money, allowance)
      || !withinCostBound(cost.planning, baseline.planning, allowance)) continue;
    const candidate = { first, span, cost };
    if (!best || compareCandidate(candidate, best) < 0) best = candidate;
  }
  return best;
};

const refreshPlan = (
  plan: DeferredObjectiveHorizonPlan,
  plannedBuckets: DeferredObjectivePlannedBucket[],
  steps: DeferredObjectiveStep[],
): DeferredObjectiveHorizonPlan => {
  const currentBucket = resolveCurrentBucketPlan(plannedBuckets, normalizeObjectiveSteps(steps), ENERGY_EPSILON_KWH);
  return { ...plan, plannedBuckets, currentBucket,
    expectedStepId: currentBucket?.expectedStepId ?? null,
    currentHourClaim: resolveCurrentHourClaim(
      resolveCurrentHourBooking(currentBucket), resolveFloorShortfallCause(plan.statusDetail),
    ) };
};

const replayCommittedRuns = (
  plan: DeferredObjectiveHorizonPlan,
  steps: DeferredObjectiveStep[],
  commitment: readonly DeferredObjectivePlanInterval[],
): DeferredObjectiveHorizonPlan => {
  if (!commitment.some((interval) => interval.keepCharging === true)) return plan;
  const needsFreeCapacity = needsEveryHour(resolveFloorShortfallCause(plan.statusDetail));
  const plannedBuckets = plan.plannedBuckets.map((bucket) => {
    const coverage = commitment.filter((interval) => (
      (interval.coversFromMs ?? interval.startsAtMs) <= bucket.startMs && interval.endsAtMs >= bucket.endMs
    ));
    return { ...bucket,
      // Preserve selected coverage: a pricier bridge must not rebook its cheap donor at zero energy.
      booked: bucket.booked && (needsFreeCapacity || bucket.plannedUsefulEnergyKWh > 0 || coverage.length > 0),
      keepCharging: bucket.plannedUsefulEnergyKWh > 0 && coverage.some((interval) => interval.keepCharging === true) };
  });
  return refreshPlan(plan, plannedBuckets, steps);
};

const nextBookedStart = (buckets: readonly DeferredObjectivePlannedBucket[], fromMs: number): number => (
  buckets.find((bucket) => bucket.startMs >= fromMs && bucket.plannedUsefulEnergyKWh > 0)?.startMs
    ?? Number.POSITIVE_INFINITY
);

const resolveSavedBucketIds = (
  buckets: readonly DeferredObjectivePlannedBucket[], commitment: readonly DeferredObjectivePlanInterval[],
): SavedBucketIds => {
  const floors = commitment.filter(hasPlannedEnergy);
  return new Set(buckets.filter((bucket) => floors.some((floor) => (
    (floor.coversFromMs ?? floor.startsAtMs) < bucket.endMs && floor.endsAtMs > bucket.startMs
  ))).map((bucket) => bucket.id));
};

/**
 * Prefer fewer EV starts. A saved plan keeps its bookings; energy it did not
 * hold yet is new, and joins a run on the same terms as a fresh plan's.
 */
export const smoothEvChargingPlan = (
  plan: DeferredObjectiveHorizonPlan,
  steps: DeferredObjectiveStep[],
  priceHorizon: readonly PriceHorizonEntry[],
  commitment: DeferredObjectivePlanInterval[] | undefined,
  allowance: ChargingContinuityAllowance,
): DeferredObjectiveHorizonPlan => {
  if (commitment === undefined) return joinChargingRuns(plan, steps, priceHorizon, new Set(), allowance);
  const replayed = replayCommittedRuns(plan, steps, commitment);
  const saved = resolveSavedBucketIds(replayed.plannedBuckets, commitment);
  const hasNewBooking = replayed.plannedBuckets.some((bucket) => (
    bucket.plannedUsefulEnergyKWh > 0 && !saved.has(bucket.id)
  ));
  return hasNewBooking ? joinChargingRuns(replayed, steps, priceHorizon, saved, allowance) : replayed;
};

const joinChargingRuns = (
  plan: DeferredObjectiveHorizonPlan,
  steps: DeferredObjectiveStep[],
  priceHorizon: readonly PriceHorizonEntry[],
  saved: SavedBucketIds,
  allowance: ChargingContinuityAllowance,
): DeferredObjectiveHorizonPlan => {
  if (plan.unplannedUsefulEnergyKWh > ENERGY_EPSILON_KWH || plan.usesDeadlineReserve
    || plan.status !== 'on_track') return plan;
  const tailStartMs = plan.departureTail?.kind === 'scheduled'
    ? plan.departureTail.startsAtMs : Number.POSITIVE_INFINITY;
  const main = plan.plannedBuckets.filter((bucket) => bucket.endMs <= tailStartMs);
  const fixedRunStartMs = nextBookedStart(plan.plannedBuckets, tailStartMs);
  const moneyPrices = buildDeferredObjectivePolicyBucketPrices(priceHorizon);
  const baseline = planCost(main, moneyPrices);
  const energyKWh = energyBooked(main);
  if (!baseline || energyKWh <= 0) return plan;
  const { costDisplay } = allowance;
  const perBreak = allowance.kind === 'manual'
    ? allowance.maxExtraCostPerBreak * costDisplay.divisor
    : Math.max(0, baseline.money / energyKWh);
  const activeSteps = new Map(getActiveObjectiveSteps(normalizeObjectiveSteps(steps)).map((step) => [step.id, step]));
  let buckets = main;
  let cost = baseline;
  let breaksAvoided = 0;
  for (;;) {
    const candidates = joinCandidates(buckets, activeSteps, moneyPrices, fixedRunStartMs, saved);
    const next = findImprovement(candidates, cost, baseline, perBreak * (breaksAvoided + 1));
    if (!next) break;
    buckets = buckets.slice(0, next.first).concat(
      next.span.map(({ moneyPrice: _price, ...bucket }) => bucket),
      buckets.slice(next.first + next.span.length),
    );
    cost = next.cost;
    breaksAvoided += 1;
  }
  if (breaksAvoided === 0) return plan;
  return {
    ...refreshPlan(plan, [...buckets, ...plan.plannedBuckets.slice(main.length)], steps),
    chargingContinuity: { breaksAvoided, extraCost: (cost.money - baseline.money) / costDisplay.divisor,
      priceUnit: costDisplay.unit },
  };
};
