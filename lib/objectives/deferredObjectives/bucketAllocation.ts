import type {
  DeferredObjectiveCommittedInterval,
  DeferredObjectiveHorizonBucket,
  BucketRoom,
  DeferredObjectiveHorizonInput,
  DeferredObjectiveAllocatedBucket,
  DeferredObjectiveStep,
} from './types';
import { bookBucketsByPrice, bookRequiredBuckets, comparePrice, resolvePriceAnchor } from './priceBand';
import { bookingStartMs, hasPlannedEnergy } from '../../../packages/shared-domain/src/deferredPlanBookedHours';

const HOUR_MS = 60 * 60 * 1000;

type BookedInterval = Pick<DeferredObjectiveCommittedInterval, 'startsAtMs' | 'endsAtMs' | 'coversFromMs'>;

export type NormalizedBucket = {
  id: string;
  sourceBucketId: string;
  physicalSpanStartMs?: number;
  startMs: number;
  endMs: number;
  durationHours: number;
  price: number | null;
  reserve: boolean;
  current: boolean;
  dailyBudgetCapKWh: number;
  higherPriorityReservedKWh: number;
  // Concurrent draw already claimed by higher-priority tasks in this hour; see the
  // field doc on `DeferredObjectiveHorizonBucket`. Drives the RATE test below.
  higherPriorityAdmissionPowerKw: number | undefined;
  room: BucketRoom;
};

/** What picks a bucket's step: the room it has and the hour it is in. */
export type StepBucket = Pick<NormalizedBucket, 'startMs' | 'room'>;

export type StepForBucket = (bucket: StepBucket) => DeferredObjectiveStep;

export type BucketAllocationResult = {
  plannedBuckets: DeferredObjectiveAllocatedBucket[];
  plannedUsefulEnergyKWh: number;
  unplannedUsefulEnergyKWh: number;
  usesDeadlineReserve: boolean;
};

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export const normalizeHorizonBuckets = (
  nowMs: number,
  deadlineAtMs: number,
  deadlineMarginMs: number,
  buckets: DeferredObjectiveHorizonBucket[],
): NormalizedBucket[] => {
  const planningEndMs = Math.max(nowMs, deadlineAtMs - deadlineMarginMs);
  const normalized: NormalizedBucket[] = [];

  for (const bucket of buckets) {
    appendNormalizedBucketSegments(bucket, nowMs, deadlineAtMs, planningEndMs, normalized);
  }

  return normalized.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
};
/* eslint-enable functional/immutable-data */

type BudgetPolicy = 'enforced' | 'lifted';

export const ENERGY_EPSILON_KWH = 0.001;

// Split and order once per solve. Probes change only the step or the budget
// allowance. A joined run keeps its shape when a commitment shrinks.
export function prepareAllocation(
  buckets: NormalizedBucket[],
  commitment: DeferredObjectiveHorizonInput['commitment'],
  policy: AllocationPolicy,
  energyNeededKWh: number,
) {
  const held = commitment.kind === 'committed' ? commitment.hours.filter(hasPlannedEnergy) : [];
  const slices = held.length ? splitAtCommitmentBoundaries(buckets, held) : buckets;
  const priority = held.length
    ? policy.committed(slices, held).filter((bucket) => isCommittedBucket(bucket, held)) : [];

  // A plan that fits its commitment never needs the expansion sort.
  let expansion: NormalizedBucket[] | undefined;
  function expansionOrder() {
    const ordered = policy.order(slices);
    return held.length ? ordered.filter((bucket) => !isCommittedBucket(bucket, held)) : ordered;
  }

  return (stepForBucket: StepForBucket, budget: BudgetPolicy = 'enforced'): BucketAllocationResult => {
    const planned = new Map<string, number>();
    let remainingKWh = energyNeededKWh;
    let plannedUsefulEnergyKWh = 0;
    let usesDeadlineReserve = false;

    function fill(order: NormalizedBucket[]): void {
      for (const bucket of order) {
        if (remainingKWh <= ENERGY_EPSILON_KWH) break;
        // A positive sliver at hour-end still carries an active claim.
        const capacity = resolveBucketStepCapacityKWh(bucket, stepForBucket(bucket), budget);
        const amount = Math.min(remainingKWh, capacity);
        if (amount <= 0) continue;
        planned.set(bucket.id, amount);
        plannedUsefulEnergyKWh += amount;
        remainingKWh -= amount;
        usesDeadlineReserve ||= bucket.reserve;
      }
    }

    fill(priority);
    if (remainingKWh > ENERGY_EPSILON_KWH) {
      expansion ??= expansionOrder();
      fill(expansion);
    }
    return {
      plannedBuckets: buildPlannedBuckets(slices, stepForBucket, planned, budget),
      plannedUsefulEnergyKWh,
      unplannedUsefulEnergyKWh: remainingKWh,
      usesDeadlineReserve,
    };
  };
}

/** Keep priced spans inside the given intervals, splitting at partial overlaps. */
export const selectBucketsInIntervals = (
  buckets: readonly NormalizedBucket[], intervals: readonly BookedInterval[],
): NormalizedBucket[] => splitAtCommitmentBoundaries(buckets, intervals)
  .filter((bucket) => isCommittedBucket(bucket, intervals));

const isInJoinedRun = (
  bucket: NormalizedBucket, intervals: readonly DeferredObjectiveCommittedInterval[],
): boolean => intervals.some((interval) => interval.keepCharging === true
  && bookingStartMs(interval) <= bucket.startMs && interval.endsAtMs >= bucket.endMs);

const averagePrice = (buckets: readonly NormalizedBucket[]): number | null => {
  let cost = 0;
  let hours = 0;
  for (const bucket of buckets) {
    if (bucket.price === null) return null;
    cost += bucket.price * bucket.durationHours;
    hours += bucket.durationHours;
  }
  return hours > 0 ? cost / hours : null;
};

// Committed buckets fill cheapest first, so a need that has shrunk, or a device
// that has become faster, leaves the dearest bookings empty. A joined charging
// run fills as one unit from its start, so it shrinks from its end, never inside.
const orderCommitmentBucketsByPrice = (
  buckets: readonly NormalizedBucket[],
  intervals: readonly DeferredObjectiveCommittedInterval[],
): NormalizedBucket[] => {
  const units: NormalizedBucket[][] = [];
  let run: NormalizedBucket[] = [];
  /* eslint-disable functional/immutable-data -- Local ordering accumulators. */
  const byTime = [...buckets].sort(compareBucketsByTime);
  for (const bucket of byTime) {
    const joined = isInJoinedRun(bucket, intervals);
    const previous = run.at(-1);
    if (joined && previous && previous.endMs === bucket.startMs && previous.reserve === bucket.reserve) {
      run.push(bucket);
      continue;
    }
    const unit = [bucket];
    units.push(unit);
    run = joined ? unit : [];
  }
  const anchor = resolvePriceAnchor(buckets);
  const ordered = units
    .flatMap((unit) => {
      const [first] = unit;
      return first ? [{ unit, reserve: first.reserve, price: averagePrice(unit), startMs: first.startMs }] : [];
    })
    .sort((left, right) => compareReserve(left, right)
      || comparePrice(left, right, anchor) || left.startMs - right.startMs);
  /* eslint-enable functional/immutable-data */
  return ordered.flatMap(({ unit }) => unit);
};

// A latest plan keeps its ordering between runs, but shrinks a joined
// run from the end like any other continuous booking.
const orderLatestCommitmentBuckets = (
  buckets: NormalizedBucket[],
  intervals: readonly DeferredObjectiveCommittedInterval[],
): NormalizedBucket[] => {
  const latestFirst = latestFirstOrder(buckets);
  const ordered: NormalizedBucket[] = [];
  let joined: NormalizedBucket[] = [];
  /* eslint-disable functional/immutable-data -- Local ordering accumulators. */
  for (const bucket of latestFirst) {
    const marked = isInJoinedRun(bucket, intervals);
    const previous = joined.at(-1);
    if (!marked || (previous && (previous.startMs !== bucket.endMs || previous.reserve !== bucket.reserve))) {
      for (const entry of joined.reverse()) ordered.push(entry);
      joined = [];
    }
    if (marked) joined.push(bucket);
    else ordered.push(bucket);
  }
  ordered.push(...joined.reverse());
  /* eslint-enable functional/immutable-data */
  return ordered;
};

const isCommittedBucket = (
  bucket: NormalizedBucket,
  intervals: readonly BookedInterval[],
): boolean => intervals.some((interval) => (
  bookingStartMs(interval) <= bucket.startMs && interval.endsAtMs >= bucket.endMs
));

// A new source grid may cross old commitment edges. Split before allocation so
// only actual committed coverage receives phase-one priority, never its neighbour.
const splitAtCommitmentBoundaries = (
  buckets: readonly NormalizedBucket[],
  intervals: readonly BookedInterval[],
): NormalizedBucket[] => buckets.flatMap((bucket) => {
  const edges = [...new Set([bucket.startMs, bucket.endMs, ...intervals.flatMap((interval) => [
    bookingStartMs(interval), interval.endsAtMs,
  ]).filter((edge) => edge > bucket.startMs && edge < bucket.endMs)])].sort((left, right) => left - right);
  if (edges.length === 2) return [bucket];
  return edges.slice(0, -1).flatMap((startMs, index) => {
    const endMs = edges[index + 1];
    if (endMs === undefined) return [];
    const fraction = (endMs - startMs) / (bucket.endMs - bucket.startMs);
    return [{
      ...bucket, id: `${bucket.id}:commit:${startMs}`, startMs, endMs,
      current: bucket.current && startMs === bucket.startMs,
      durationHours: (endMs - startMs) / HOUR_MS,
      dailyBudgetCapKWh: bucket.dailyBudgetCapKWh * fraction,
      higherPriorityReservedKWh: bucket.higherPriorityReservedKWh * fraction,
    }];
  });
});

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
const appendNormalizedBucketSegments = (
  bucket: DeferredObjectiveHorizonBucket,
  nowMs: number,
  deadlineAtMs: number,
  planningEndMs: number,
  normalized: NormalizedBucket[],
): void => {
  if (!isValidBucket(bucket)) return;
  const startMs = Math.max(bucket.startMs, nowMs);
  const endMs = Math.min(bucket.endMs, deadlineAtMs);
  if (endMs <= startMs) return;

  const splitAtMs = planningEndMs > startMs && planningEndMs < endMs
    ? planningEndMs
    : null;
  if (splitAtMs === null) {
    normalized.push(buildBucketSegment(bucket, startMs, endMs, startMs >= planningEndMs, nowMs, bucket.id));
    return;
  }
  normalized.push(buildBucketSegment(bucket, startMs, splitAtMs, false, nowMs, `${bucket.id}:primary`));
  normalized.push(buildBucketSegment(bucket, splitAtMs, endMs, true, nowMs, `${bucket.id}:reserve`));
};
/* eslint-enable functional/immutable-data */

// One segment of `bucket` (the whole of it, or its primary or reserve part).
// The bucket's own bounds scale its energy cap onto the segment.
const buildBucketSegment = (
  bucket: DeferredObjectiveHorizonBucket,
  startMs: number,
  endMs: number,
  reserve: boolean,
  nowMs: number,
  segmentId: string,
): NormalizedBucket => {
  const durationHours = (endMs - startMs) / HOUR_MS;
  const originalDurationMs = Math.max(1, bucket.endMs - bucket.startMs);
  const usefulEnergyCapKWh = resolveSegmentUsefulEnergyCapKWh(
    bucket.maxUsefulEnergyKWh,
    endMs - startMs,
    originalDurationMs,
  );
  const higherPriorityReservedKWh = resolveOverlappingReservedEnergyKWh(
    bucket.higherPriorityEnergyReservations,
    startMs,
    endMs,
  );
  // Room is a per-source-bucket rate bound (kW), not an
  // integral — segment splits inherit the same rate. The per-hour ceiling
  // applies it as `rate × segmentDurationHours` so the primary/reserve
  // split still respects the hour-aligned forecast.
  return {
    id: segmentId,
    sourceBucketId: bucket.sourceBucketId,
    ...(bucket.physicalSpanStartMs === undefined ? {} : { physicalSpanStartMs: bucket.physicalSpanStartMs }),
    startMs,
    endMs,
    durationHours,
    price: bucket.price,
    reserve,
    current: startMs <= nowMs && endMs > nowMs,
    dailyBudgetCapKWh: usefulEnergyCapKWh,
    higherPriorityReservedKWh,
    room: bucket.room,
    higherPriorityAdmissionPowerKw: bucket.higherPriorityAdmissionPowerKw,
  };
};

const resolveOverlappingReservedEnergyKWh = (
  reservations: DeferredObjectiveHorizonBucket['higherPriorityEnergyReservations'],
  startMs: number,
  endMs: number,
): number => {
  let reservedKWh = 0;
  for (const reservation of reservations ?? []) {
    const durationMs = reservation.endMs - reservation.startMs;
    if (durationMs <= 0 || reservation.plannedKWh <= 0) continue;
    const overlapMs = Math.max(
      0,
      Math.min(endMs, reservation.endMs) - Math.max(startMs, reservation.startMs),
    );
    reservedKWh += reservation.plannedKWh * (overlapMs / durationMs);
  }
  return reservedKWh;
};

const isValidBucket = (bucket: DeferredObjectiveHorizonBucket): boolean => (
  typeof bucket.id === 'string'
  && bucket.id.trim() !== ''
  && Number.isFinite(bucket.startMs)
  && Number.isFinite(bucket.endMs)
  && bucket.endMs > bucket.startMs
);

const resolveSegmentUsefulEnergyCapKWh = (
  maxUsefulEnergyKWh: number | undefined,
  segmentDurationMs: number,
  originalDurationMs: number,
): number => {
  if (typeof maxUsefulEnergyKWh !== 'number' || !Number.isFinite(maxUsefulEnergyKWh)) {
    return Number.POSITIVE_INFINITY;
  }
  if (maxUsefulEnergyKWh <= 0) return 0;
  return maxUsefulEnergyKWh * (segmentDurationMs / originalDurationMs);
};

const latestFirstOrder = (buckets: NormalizedBucket[]): NormalizedBucket[] => (
  [...buckets].sort((a, b) => compareReserve(a, b) || compareBucketsByTime(b, a))
);

export const sortBucketsForAllocation = (buckets: NormalizedBucket[]): NormalizedBucket[] => {
  // Resolve the price anchor (set min positive price) ONCE for the whole sort so
  // every bucket bands against the same reference — that keeps `priceFillBand` a
  // pure function of price within the sort, so the induced order stays a
  // transitive total order.
  const anchor = resolvePriceAnchor(buckets);
  return [...buckets].sort((left, right) => compareBucketsForAllocation(left, right, anchor));
};

const pricePolicy = {
  order: sortBucketsForAllocation,
  committed: orderCommitmentBucketsByPrice,
  book: bookBucketsByPrice,
  hold: {},
};

const departurePolicy = {
  order: latestFirstOrder,
  committed: orderLatestCommitmentBuckets,
  book: bookRequiredBuckets,
  hold: { departureHold: 'waiting' as const },
};

export type AllocationPolicy = typeof pricePolicy | typeof departurePolicy;

export const allocationPolicy = (
  objective: Pick<DeferredObjectiveHorizonInput['objective'], 'allocationOrder'>,
): AllocationPolicy => (
  objective.allocationOrder === 'latest' ? departurePolicy : pricePolicy
);

const compareBucketsForAllocation = (
  left: NormalizedBucket,
  right: NormalizedBucket,
  anchor: number | null,
): number => (
  compareReserve(left, right)
  || comparePrice(left, right, anchor)
  || left.startMs - right.startMs
  || left.endMs - right.endMs
);

const compareBucketsByTime = (
  left: NormalizedBucket,
  right: NormalizedBucket,
): number => (
  left.startMs - right.startMs
  || left.endMs - right.endMs
);

const compareReserve = (
  left: Pick<NormalizedBucket, 'reserve'>,
  right: Pick<NormalizedBucket, 'reserve'>,
): number => {
  if (left.reserve === right.reserve) return 0;
  return left.reserve ? 1 : -1;
};

// Per-hour kWh ceiling. Three caps stacked via Math.min:
//   - `step.usefulPowerKw × durationHours`: device-side step capacity.
//   - `bucket.dailyBudgetCapKWh`: daily-budget per-bucket pacing slice
//     (Infinity for `exemptFromBudget` tasks).
//   - Forecast or capacity multiplied by duration. Zero binds. Only an
//     unbounded bucket skips this cap.
export const resolveBucketStepCapacityKWh = (
  bucket: NormalizedBucket,
  step: DeferredObjectiveStep,
  budget: BudgetPolicy = 'enforced',
): number => {
  // Rate test, but ONLY against concurrent contention. A higher-priority task's
  // claim is a real simultaneous draw, so a rung that does not fit the residual
  // cannot share the hour and the hour is not this task's to plan on.
  //
  // It deliberately does NOT apply when the only thing consuming headroom is the
  // background forecast. That is an hourly AVERAGE against an hourly ENERGY
  // allowance (`notes/safe-pace-two-constraints.md`: `hourlyAllowanceKWh`, with
  // `sustainableRateKw` "the same value read as a rate"), so it bounds how much the
  // hour can hold, not whether the device may run in it — an hour with 0.86 kW of
  // room holds 0.86 kWh, which a 1.38 kW charger takes in 37 minutes. Zeroing such
  // an hour is what made a budget-bound plan read as physically impossible, and it
  // enforced an instantaneous limit the live capacity guard already owns, at plan
  // time, from a forecast average. A grid import limit is the same trade: the
  // forecast spends its target as an hourly rate, and live admission alone holds
  // measured import under it.
  const { room } = bucket;
  if (
    bucket.higherPriorityAdmissionPowerKw !== undefined
    && bucket.higherPriorityAdmissionPowerKw > 0
    && room.kind !== 'unbounded'
    && step.admissionPowerKw > room.kw
  ) {
    return 0;
  }
  const stepCapacityKWh = step.usefulPowerKw * bucket.durationHours;
  const headroomCapKWh = room.kind === 'unbounded'
    ? Number.POSITIVE_INFINITY
    : room.kw * bucket.durationHours;
  // Lift only the raw budget slice, retaining the reservation subtraction.
  // A slice already large enough for this rung was not budget-bound; making
  // that slice infinite would wrongly erase another task's claim as well.
  const dailyBudgetCapKWh = budget === 'lifted'
    ? Math.max(bucket.dailyBudgetCapKWh, stepCapacityKWh)
    : bucket.dailyBudgetCapKWh;
  const energyAfterReservationsKWh = Math.max(0, dailyBudgetCapKWh - bucket.higherPriorityReservedKWh);
  return Math.max(0, Math.min(stepCapacityKWh, energyAfterReservationsKWh, headroomCapKWh));
};

const buildPlannedBuckets = (
  buckets: NormalizedBucket[],
  stepForBucket: StepForBucket,
  plannedByBucketId: ReadonlyMap<string, number>,
  budget: BudgetPolicy,
): DeferredObjectiveAllocatedBucket[] => {
  return buckets.map((bucket) => {
    const step = stepForBucket(bucket);
    const plannedUsefulEnergyKWh = plannedByBucketId.get(bucket.id) ?? 0;
    return {
      id: bucket.id,
      sourceBucketId: bucket.sourceBucketId,
      ...(bucket.physicalSpanStartMs === undefined ? {} : { physicalSpanStartMs: bucket.physicalSpanStartMs }),
      startMs: bucket.startMs,
      endMs: bucket.endMs,
      durationHours: bucket.durationHours,
      price: bucket.price,
      reserve: bucket.reserve,
      current: bucket.current,
      usefulEnergyCapacityKWh: resolveBucketStepCapacityKWh(bucket, step, budget),
      plannedUsefulEnergyKWh,
      availableStepId: step.id,
      plannedAdmissionPowerKw: plannedUsefulEnergyKWh > 0 ? step.admissionPowerKw : 0,
    };
  });
};
