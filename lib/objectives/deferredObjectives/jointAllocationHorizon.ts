import { bookingStartMs } from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import {
  ENERGY_EPSILON_KWH, normalizeHorizonBuckets, resolveBucketStepCapacityKWh, type NormalizedBucket,
} from './bucketAllocation';
import { admitUnderPowerLimit, hasObjectiveSteps, resolveStepForBucket } from './horizonPlanner';
import {
  allocateJointDeviceGoals,
  type GoalBookingWitness,
  type JointDeviceAllocation,
  type JointDeviceBooking,
  type JointDeviceGoal,
  type JointDeviceSlice,
} from './jointDeviceAllocation';
import { keepsHeating, type ContinuousHeating } from './continuousHeating';
import { getActiveObjectiveSteps, normalizeObjectiveSteps } from './stepSelection';
import type {
  DeferredObjectiveCommittedInterval,
  DeferredObjectiveHorizonInput,
  DeferredObjectiveHorizonPlan,
  DeferredObjectiveStep,
} from './types';

/** A goal and the result of solving for it alone on the device's remaining room. */
export type StandaloneGoalAllocation = {
  goal: JointDeviceGoal;
  /** Only a goal with a grant needs its own independent proof. */
  plan: DeferredObjectiveHorizonPlan | undefined;
  heating: ContinuousHeating;
};

/** A period that keeps a room warm at 0 kWh, at the highest target among the goals that hold it. */
export type JointDeviceHold = Pick<JointDeviceBooking,
  'sourceBucketId' | 'physicalSpanStartMs' | 'startMs' | 'endMs'> & { targetC: number };

type TimedWitness = {
  startMs: number;
  endMs: number;
  witness: GoalBookingWitness;
};

export const needsIndependentPlan = (permissions: JointDeviceGoal['permissions']): boolean => (
  permissions.budgetExempt || permissions.limitLowerPriority || permissions.pauseLowerPriority
);

const collectWitnesses = (
  standalones: readonly StandaloneGoalAllocation[], steps: ReadonlyMap<string, DeferredObjectiveStep>,
): TimedWitness[] => standalones.flatMap(({ goal, plan }) => {
  const { permissions } = goal;
  if (!plan || !needsIndependentPlan(permissions)) return [];
  return plan.plannedBuckets.flatMap((bucket) => {
    const step = bucket.availableStepId === undefined ? undefined : steps.get(bucket.availableStepId);
    if (!step || !bucket.booked || bucket.plannedUsefulEnergyKWh <= 0) return [];
    const startMs = Math.max(goal.startsAtMs, bucket.startMs);
    const endMs = Math.min(goal.deadlineAtMs, bucket.endMs);
    if (startMs >= endMs) return [];
    return [{ startMs, endMs, witness: {
      goalId: goal.goalId, revision: goal.revision, step, permissions,
      maxUsefulKWh: bucket.plannedUsefulEnergyKWh * (endMs - startMs) / (bucket.endMs - bucket.startMs),
    } }];
  });
});

const overlapping = (startMs: number, endMs: number, bucket: NormalizedBucket): boolean => (
  startMs < bucket.endMs && endMs > bucket.startMs
);

function divideBucket(
  bucket: NormalizedBucket,
  step: DeferredObjectiveStep,
  witnesses: readonly TimedWitness[],
  commitments: readonly DeferredObjectiveCommittedInterval[],
): JointDeviceSlice[] {
  const matches = witnesses.filter(({ startMs, endMs }) => overlapping(startMs, endMs, bucket));
  const held = commitments.filter((span) => overlapping(bookingStartMs(span), span.endsAtMs, bucket));
  // An old draw end is a preference, never a new capacity or grant boundary.
  // Splitting on it would prorate a full-window witness again on each replan.
  const boundaries = matches.flatMap(({ startMs, endMs }) => [startMs, endMs])
    .filter((atMs) => atMs > bucket.startMs && atMs < bucket.endMs);
  const ends = [...new Set(boundaries)].sort((left, right) => left - right).concat(bucket.endMs);
  const ordinaryKWh = resolveBucketStepCapacityKWh(bucket, step);
  const physicalKWh = resolveBucketStepCapacityKWh(bucket, step, 'lifted');
  return ends.map((endMs, index) => {
    const startMs = ends[index - 1] ?? bucket.startMs;
    const durationMs = endMs - startMs;
    const share = durationMs / (bucket.endMs - bucket.startMs);
    let committedKWh = 0;
    for (const span of held) {
      const from = bookingStartMs(span);
      const overlap = Math.min(endMs, span.endsAtMs) - Math.max(startMs, from);
      if (overlap > 0) committedKWh += span.plannedKWh * overlap / (span.endsAtMs - from);
    }
    return {
      sourceBucketId: bucket.sourceBucketId, physicalSpanStartMs: bucket.physicalSpanStartMs ?? bucket.startMs,
      startMs, endMs, price: bucket.price,
      ordinary: { step, maxUsefulKWh: ordinaryKWh * share },
      sameRungPhysicalKWh: physicalKWh * share,
      committedKWh,
      witnesses: matches.flatMap((match) => match.startMs <= startMs && match.endMs >= endMs ? [{
        ...match.witness, maxUsefulKWh: match.witness.maxUsefulKWh * durationMs / (match.endMs - match.startMs),
      }] : []),
    };
  });
}

/** The stretch of each room-heating goal, outside the periods the solver booked. */
function holdBetweenBookings(
  standalones: readonly StandaloneGoalAllocation[], slices: readonly JointDeviceSlice[],
  { bookings, goals: results }: Extract<JointDeviceAllocation, { kind: 'allocated' }>, nowMs: number,
): JointDeviceHold[] {
  const startMs = standalones.some(({ heating }) => heating === 'started') ? nowMs : bookings[0]?.startMs;
  if (startMs === undefined) return [];
  const priced = bookings.map((booking) => ({ ...booking,
    price: slices.find((slice) => slice.startMs <= booking.startMs && booking.startMs < slice.endMs)?.price ?? null,
  }));
  const holders = standalones.flatMap(({ goal, heating }) => {
    if (goal.kind !== 'heating' || heating === 'off') return [];
    const { goalId, targetC, startsAtMs, deadlineAtMs, remainingKWh } = goal;
    const missing = results.find((result) => result.goalId === goalId)?.shortfallKWh ?? 0;
    return [{
      targetC, startsAtMs, deadlineAtMs, canFinish: missing <= ENERGY_EPSILON_KWH,
      // A met goal has no energy ahead to pause for.
      energyBookings: remainingKWh > ENERGY_EPSILON_KWH
        ? priced.filter(({ endMs }) => endMs <= deadlineAtMs) : [],
    }];
  });
  const edges = [startMs, ...holders.flatMap((goal) => [goal.startsAtMs, goal.deadlineAtMs]),
    ...bookings.flatMap((booking) => [booking.startMs, booking.endMs])].sort((a, b) => a - b);
  return slices.flatMap((slice) => {
    const { sourceBucketId, physicalSpanStartMs, price } = slice;
    const inner = [...new Set(edges.filter((atMs) => atMs > slice.startMs && atMs < slice.endMs))];
    return [...inner, slice.endMs].flatMap((endMs, index) => {
      const span = { startMs: inner[index - 1] ?? slice.startMs, endMs, price };
      if (span.startMs < startMs
        || bookings.some((booking) => booking.startMs < endMs && booking.endMs > span.startMs)) return [];
      const targets = holders.filter((goal) => goal.startsAtMs <= span.startMs && endMs <= goal.deadlineAtMs
        && keepsHeating(span, goal.energyBookings, goal.canFinish)).map(({ targetC }) => targetC);
      return targets.length === 0 ? []
        : [{ sourceBucketId, physicalSpanStartMs, startMs: span.startMs, endMs, targetC: Math.max(...targets) }];
    });
  });
}

type OrdinaryHorizon = Omit<DeferredObjectiveHorizonInput, 'objective'> & {
  objective: Pick<DeferredObjectiveHorizonInput['objective'],
    'deadlineAtMs' | 'fullyReserved' | 'lowerRankedReserveKw'>;
};

/** Resolve one physical horizon. Ordinary room and each standalone witness use the existing ladder. */
export function allocateGoalsOnDeviceHorizon(
  ordinary: OrdinaryHorizon, standalones: readonly StandaloneGoalAllocation[],
): { result: JointDeviceAllocation; holds: readonly JointDeviceHold[] } {
  const { powerLimit, objective, commitment } = ordinary;
  const normalized = getActiveObjectiveSteps(normalizeObjectiveSteps(ordinary.steps));
  const active = admitUnderPowerLimit(normalized, powerLimit);
  if (!hasObjectiveSteps(active)) return { result: { kind: 'unavailable' }, holds: [] };
  const steps = new Map(active.map((step) => [step.id, step]));
  const witnesses = collectWitnesses(standalones, steps);
  const held = commitment.kind === 'committed' ? commitment.hours : [];
  const goalDeadlines = standalones.map(({ goal }) => goal.deadlineAtMs);
  const horizonEndMs = Math.max(objective.deadlineAtMs, ...goalDeadlines);
  const slices = normalizeHorizonBuckets(ordinary.nowMs, horizonEndMs, 0, ordinary.buckets)
    .flatMap((bucket) => divideBucket(bucket, resolveStepForBucket(
      bucket.room, active, objective, powerLimit,
    ), witnesses, held));
  const result = allocateJointDeviceGoals(standalones.map(({ goal }) => goal), slices);
  return {
    result, holds: result.kind === 'allocated' ? holdBetweenBookings(standalones, slices, result, ordinary.nowMs) : [],
  };
}
