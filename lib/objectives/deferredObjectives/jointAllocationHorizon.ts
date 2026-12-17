import { bookingStartMs } from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import { normalizeHorizonBuckets, resolveBucketStepCapacityKWh, type NormalizedBucket } from './bucketAllocation';
import { admitUnderPowerLimit, hasObjectiveSteps, resolveStepForBucket } from './horizonPlanner';
import {
  allocateJointDeviceGoals,
  type GoalBookingWitness,
  type JointDeviceAllocation,
  type JointDeviceGoal,
  type JointDeviceSlice,
} from './jointDeviceAllocation';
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
  plan: DeferredObjectiveHorizonPlan;
};

type TimedWitness = {
  startMs: number;
  endMs: number;
  witness: GoalBookingWitness;
};

const collectWitnesses = (
  standalones: readonly StandaloneGoalAllocation[], steps: ReadonlyMap<string, DeferredObjectiveStep>,
): TimedWitness[] => standalones.flatMap(({ goal, plan }) => {
  const { permissions } = goal;
  if (!permissions.budgetExempt && !permissions.limitLowerPriority && !permissions.pauseLowerPriority) return [];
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
  const boundaries = [
    ...matches.flatMap(({ startMs, endMs }) => [startMs, endMs]),
    ...held.flatMap((span) => [bookingStartMs(span), span.endsAtMs]),
  ].filter((atMs) => atMs > bucket.startMs && atMs < bucket.endMs);
  const ends = [...new Set(boundaries)].sort((left, right) => left - right).concat(bucket.endMs);
  const ordinaryKWh = resolveBucketStepCapacityKWh(bucket, step);
  const physicalKWh = resolveBucketStepCapacityKWh({ ...bucket, budgetCapPolicy: 'lifted' }, step);
  return ends.map((endMs, index) => {
    const startMs = ends[index - 1] ?? bucket.startMs;
    const durationMs = endMs - startMs;
    const share = durationMs / (bucket.endMs - bucket.startMs);
    let committedKWh = 0;
    for (const span of held) {
      const from = bookingStartMs(span);
      if (from <= startMs && span.endsAtMs >= endMs) {
        committedKWh += span.plannedKWh * durationMs / (span.endsAtMs - from);
      }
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

/** Resolve one physical horizon. Ordinary room and each standalone witness use the existing ladder. */
export function allocateGoalsOnDeviceHorizon(
  ordinary: DeferredObjectiveHorizonInput, standalones: readonly StandaloneGoalAllocation[],
): JointDeviceAllocation {
  const { powerLimit, objective, commitment } = ordinary;
  const normalized = getActiveObjectiveSteps(normalizeObjectiveSteps(ordinary.steps));
  const active = admitUnderPowerLimit(normalized, powerLimit);
  if (!hasObjectiveSteps(active)) return { kind: 'unavailable' };
  const steps = new Map(active.map((step) => [step.id, step]));
  const witnesses = collectWitnesses(standalones, steps);
  const held = commitment.kind === 'committed' ? commitment.hours : [];
  const goalDeadlines = standalones.map(({ goal }) => goal.deadlineAtMs);
  const horizonEndMs = Math.max(objective.deadlineAtMs, ...goalDeadlines);
  const slices = normalizeHorizonBuckets(ordinary.nowMs, horizonEndMs, 0, ordinary.buckets)
    .flatMap((bucket) => divideBucket(bucket, resolveStepForBucket(
      bucket, active, objective.fullyReserved, objective.lowerRankedReserveKw, powerLimit,
    ), witnesses, held));
  return allocateJointDeviceGoals(standalones.map(({ goal }) => goal), slices);
}
