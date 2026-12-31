import { finalizeHorizonPlan } from './currentHourClaim';
import { bookRequiredBuckets } from './priceBand';
import type { DeferredObjectivePriorityReservation } from './types';
import { NO_UNBOOKED_POWER, type UnbookedPower } from './devicePowerReserve';
import type { TaskEvaluation } from './taskEvaluation';
import { remainingUnscheduledEnergyKWh } from './partialPriceSchedule';

const CONTENTION_EPSILON_KWH = 0.001;

/**
 * Attribute a fresh allocation shortfall to higher-priority load, the bookings of
 * tasks above and the power reserved for devices above, only when
 * removing that load fits.
 */
export const resolveHigherPriorityContentionEvaluation = (
  evaluation: TaskEvaluation,
  higherPriorityReservations: readonly DeferredObjectivePriorityReservation[],
  higherPriorityUnbookedPower: UnbookedPower,
  buildWithoutReservations: () => TaskEvaluation,
): TaskEvaluation => {
  if (evaluation.planning.kind !== 'allocated') return evaluation;
  if (higherPriorityReservations.length === 0 && higherPriorityUnbookedPower === NO_UNBOOKED_POWER) return evaluation;
  const { plan } = evaluation.planning;
  if (plan.frozenRead || remainingUnscheduledEnergyKWh(plan) <= CONTENTION_EPSILON_KWH) return evaluation;
  const control = buildWithoutReservations();
  if (control.planning.kind !== 'allocated'
    || remainingUnscheduledEnergyKWh(control.planning.plan) > CONTENTION_EPSILON_KWH) return evaluation;
  // Cause, bookings and claim change together, so the saved hours and the frozen
  // read agree with the fresh answer: short because of a higher-priority task, this
  // task needs every hour it can get.
  const floorShortfallCause = 'higher_priority_load';
  const held = new Set(plan.plannedBuckets.filter((bucket) => bucket.booked).map(({ id }) => id));
  const plannedBuckets = bookRequiredBuckets(plan.plannedBuckets, floorShortfallCause)
    .map((bucket) => ({ ...bucket, booked: bucket.booked || held.has(bucket.id) }));
  const currentBucket = plan.currentBucket && {
    ...plan.currentBucket,
    booked: plannedBuckets.find((bucket) => bucket.current)?.booked === true,
  };
  const adjusted = finalizeHorizonPlan({
    ...plan,
    status: 'at_risk',
    statusDetail: 'limited_by_higher_priority_task',
    floorShortfallCause,
    plannedBuckets,
    currentBucket,
  });
  return { ...evaluation, planning: { kind: 'allocated', plan: adjusted } };
};
