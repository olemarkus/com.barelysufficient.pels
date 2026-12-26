import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { SteppedLoadStep } from '../../../packages/contracts/src/types';
import { resolveSmartTaskBudgetRole } from '../../../packages/shared-domain/src/smartTaskCopy/shortfallCauses';
import { revisionShortfall } from './floorShortfallCause';
import type { DeferredObjectiveCurrentBucketPlan, DeferredObjectiveHorizonPlan } from './types';

// Shortfall causes that mean the task cannot finish within its plan: it needs every
// hour it can get. The planner books every hour for such a task, and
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

type Claim = Pick<DeferredObjectiveHorizonPlan, 'currentHourClaim' | 'claimReason' | 'runsOnAvailablePower'>;
export type HorizonSchedule = Omit<DeferredObjectiveHorizonPlan, 'currentHourClaim' | 'claimReason' | 'budgetRole'>;

/** Price bookings include zero-energy intervals. A legacy commitment may
 * have omitted one even though the settled shortfall needs every interval. */
export function resolveCurrentHourClaim(
  booking: CurrentHourBooking, cause: DeferredObjectiveActivePlanFloorShortfallCause,
): Claim {
  if (booking !== 'unbooked') return { currentHourClaim: 'claimed', claimReason: booking };
  return needsEveryHour(cause)
    ? { currentHourClaim: 'claimed', claimReason: 'shortfall' }
    : { currentHourClaim: 'released', claimReason: 'unbooked' };
}

function scheduledClaim(schedule: HorizonSchedule): Claim {
  // A later contention verdict can rebook intervals. It cannot revoke
  // a live departure decision or start an interim hold charging.
  if (schedule.departureHold === 'interim') {
    return { currentHourClaim: 'released', claimReason: 'departure_interim' };
  }
  if (schedule.departureTail?.kind === 'scheduled' && schedule.maximumStepId !== undefined) {
    return { currentHourClaim: 'claimed', claimReason: 'departure_tail' };
  }
  const booking = resolveCurrentHourBooking(schedule.currentBucket);
  const partial = schedule.partialPriceSchedule;
  // A gap in published prices cannot by itself claim an idle interval. Room
  // heating that has started keeps the periods it booked.
  if (partial && (booking === 'unbooked' || (booking === 'booked_without_energy' && !schedule.heatingStarted))) {
    if (partial.fallbackStartsAtMs !== undefined && schedule.horizonStartMs >= partial.fallbackStartsAtMs) {
      return { currentHourClaim: 'claimed', claimReason: 'price_fallback', runsOnAvailablePower: true };
    }
    return { currentHourClaim: 'released', claimReason: 'waiting_for_prices' };
  }
  return resolveCurrentHourClaim(booking, schedule.floorShortfallCause);
}

/** Finalize selected work before admission. Only the settled cause and
 * booking carry authority across a restart. Forecast text never does. */
export function finalizeHorizonPlan(schedule: HorizonSchedule): DeferredObjectiveHorizonPlan {
  const { runsOnAvailablePower: _previousFallback, ...selected } = schedule;
  return {
    ...selected,
    budgetRole: resolveSmartTaskBudgetRole(revisionShortfall(schedule)),
    ...scheduledClaim(schedule),
  };
}

type ClaimAdjustment =
  | { kind: 'idle_energy' }
  | { kind: 'cheaper_periods'; lowestStepId: string | null }
  | { kind: 'booked_step'; step: SteppedLoadStep }
  | { kind: 'deadline_recovery' };

/** Live policy owners establish eligibility. Adjust only this decision,
 * preserving the selected intervals, energy and settled shortfall. */
export function adjustCurrentClaim(
  plan: DeferredObjectiveHorizonPlan, adjustment: ClaimAdjustment,
): DeferredObjectiveHorizonPlan {
  switch (adjustment.kind) {
    case 'idle_energy':
      // Idle removes the promise while retaining the previously eligible
      // window, including a priced one before partial fallback starts.
      return plan.claimReason === 'booked_with_energy' || plan.claimReason === 'booked_continuous'
        ? { ...plan, claimReason: 'booked_without_energy' } : plan;
    case 'cheaper_periods':
      return {
        ...plan, claimReason: adjustment.kind, coveredByCheaperPeriods: true,
        ...(adjustment.lowestStepId === null
          ? { currentHourClaim: 'released' as const } : { maximumStepId: adjustment.lowestStepId }),
      };
    case 'booked_step':
      // A dear period the task keeps: the claim stands, up to this step.
      return { ...plan, maximumStepId: adjustment.step.id, maximumStepPowerW: adjustment.step.planningPowerW };
    case 'deadline_recovery':
      return { ...plan, claimReason: adjustment.kind, currentHourClaim: 'claimed', runsOnAvailablePower: true };
    default:
      return adjustment satisfies never;
  }
}
