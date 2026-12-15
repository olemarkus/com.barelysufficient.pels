import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { DeferredObjectiveCurrentBucketPlan, DeferredObjectiveCurrentHourClaim } from './types';

// Shortfall causes that mean the task cannot finish within its plan: it needs every
// hour it can get. The planner books every hour for such a task (`bookBuckets`), and
// the claim reads the settled cause too, so a commitment saved before that rule, or
// an hour outside it, is not given up.
//
//   `budget`        — the soft daily budget net of forecast background bound the
//                     floor. The hour was zeroed by a FORECAST, not by physics.
//   `time_capacity` — physical/time even with the budget cap lifted.
//   `higher_priority_load` — a higher-priority task's bookings or the devices
//                     above's reserved steps leave it short
//                     (`limited_by_higher_priority_task`); for this hour it is
//                     as short as `time_capacity`.
//
// The other causes are deliberately absent. `step_power` (`feasible_above_floor`)
// means the climbed-band probe already PROVED the booked hours finish the job once
// the executor climbs — the normal state of a stepped thermal task, so treating it
// as "needs every hour" would switch price optimisation off for most of them.
// `estimate` is a shortfall made entirely of the `k·SE` variance padding. `none` is
// no shortfall. In all three the task CAN finish without an unbooked hour.
const CAUSES_THAT_NEED_EVERY_HOUR: ReadonlySet<DeferredObjectiveActivePlanFloorShortfallCause> = new Set([
  'budget',
  'time_capacity',
  'higher_priority_load',
]);

export const needsEveryHour = (cause: DeferredObjectiveActivePlanFloorShortfallCause): boolean => (
  CAUSES_THAT_NEED_EVERY_HOUR.has(cause)
);

// How the plan books the current hour: not at all, booked with nothing promised (the
// forecast left no room), or booked with energy. One reading for every producer, so
// the fresh plan, the frozen read and the contention overlay cannot disagree.
export type CurrentHourBooking = 'unbooked' | 'booked_without_energy' | 'booked_with_energy' | 'booked_continuous';

export const resolveCurrentHourBooking = (
  currentBucket: DeferredObjectiveCurrentBucketPlan | null,
): CurrentHourBooking => {
  if (currentBucket === null || !currentBucket.booked) return 'unbooked';
  // Scheduling deliberately traded a bounded price premium for this run.
  if (currentBucket.keepCharging && currentBucket.plannedUsefulEnergyKWh > 0) return 'booked_continuous';
  return currentBucket.plannedUsefulEnergyKWh > 0 ? 'booked_with_energy' : 'booked_without_energy';
};

/**
 * What claim a smart task's plan has on the CURRENT period, from its booking and
 * the settled shortfall cause. Every plan producer (the fresh allocation, the
 * saved plan read between settles, the higher-priority overlay) answers through
 * here, so they cannot drift into different questions.
 *
 * - `claimed`: the plan books this period, or the task falls short and needs every
 *   period. A period booked at 0 kWh (wanted on price, but the forecast left no
 *   room) is claimed the same way: it promises nothing, and the planner gives the
 *   device whatever capacity is actually free.
 * - `released`: the plan does not book it and the task finishes without it.
 *
 * A claimed period is given up in one place only: `withCurrentPeriodNeed`.
 */
export const resolveCurrentHourClaim = (
  currentHourBooking: CurrentHourBooking,
  floorShortfallCause: DeferredObjectiveActivePlanFloorShortfallCause,
): DeferredObjectiveCurrentHourClaim => (
  currentHourBooking === 'unbooked' && !needsEveryHour(floorShortfallCause) ? 'released' : 'claimed'
);
