import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';
import type { ObjectiveDeviceInput } from '../types';
import { resolveCurrentHourBooking } from './currentHourClaim';
import type { DeferredObjectiveHorizonPlan, DeferredObjectiveStep } from './types';

const EPSILON_KWH = 0.001;

// What the bookings can still deliver at their booked steps. A saved plan read
// mid-period keeps the whole period's kWh on the current booking, so only its
// remaining share counts; a fresh plan's current bucket already starts now.
const remainingBookedKWh = (plan: DeferredObjectiveHorizonPlan): number => {
  let totalKWh = 0;
  for (const bucket of plan.plannedBuckets) {
    const fromMs = Math.max(bucket.startMs, plan.horizonStartMs);
    const spanMs = bucket.endMs - bucket.startMs;
    if (bucket.endMs > fromMs && spanMs > 0) {
      totalKWh += Math.max(0, bucket.plannedUsefulEnergyKWh) * ((bucket.endMs - fromMs) / spanMs);
    }
  }
  return totalKWh;
};

const isCeilingCandidate = (plan: DeferredObjectiveHorizonPlan): boolean => {
  if (plan.maximumStepId !== undefined || plan.departureHold !== undefined) return false;
  if (!plan.currentHourFacts.cheaperHourAhead) return false;
  if (plan.energyNeededKWh <= EPSILON_KWH) return false;
  // A charger that needs to climb to finish (behind, or a plan short at its booked steps) keeps climbing.
  if (plan.energyNeededKWh > remainingBookedKWh(plan) + EPSILON_KWH) return false;
  const booking = resolveCurrentHourBooking(plan.currentBucket);
  return booking === 'booked_with_energy' || booking === 'booked_continuous';
};

/**
 * Keep a stepped charger's energy for the cheaper booked periods ahead.
 *
 * Bookings are floors: a claimed period lets the charger climb to whatever room
 * allows. While a later booked period is meaningfully cheaper, climbing past the
 * booked step only moves energy out of that cheaper period. So the current period
 * is held to its booked step, and to the lowest step once the car is ahead of the
 * period's milestone. A stepped charger keeps charging instead of being released,
 * which keeps an "Avoid charging breaks" run unbroken and avoids stop-start
 * between booked periods. The cheapest booked periods have no cheaper period
 * ahead and stay uncapped, so the energy lands there.
 *
 * Applies only to an EV charger whose objective rungs are its executable ladder,
 * and only while energy is still needed and the remaining bookings at their
 * booked steps cover all of it. A plan that needs the charger to climb keeps climbing. A
 * departure-tail ceiling, a departure hold or an unbooked period wins.
 */
export const withCheaperAheadStepCeiling = (
  plan: DeferredObjectiveHorizonPlan,
  device: ObjectiveDeviceInput,
  steps: readonly DeferredObjectiveStep[],
): DeferredObjectiveHorizonPlan => {
  if (!isEvDevice(device) || device.permittedChargingEnvelopes !== undefined || !isCeilingCandidate(plan)) return plan;
  const ladderIds = new Set(device.steppedLoadProfile?.steps.map((step) => step.id) ?? []);
  const executable = steps
    .filter((step) => ladderIds.has(step.id) && step.usefulPowerKw > 0)
    .sort((left, right) => left.admissionPowerKw - right.admissionPowerKw);
  const lowest = executable[0];
  if (executable.length < 2 || lowest === undefined) return plan;
  const booked = executable.find((step) => step.id === plan.currentBucket?.expectedStepId) ?? lowest;
  const ceiling = plan.currentHourFacts.aheadOfHourMilestone ? lowest : booked;
  return { ...plan, currentHourClaim: 'claimed', maximumStepId: ceiling.id };
};
