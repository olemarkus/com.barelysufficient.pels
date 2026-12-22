import type { ObjectiveDeviceInput } from '../types';
import type { StoredObjectiveEntry } from './goalIdentity';
import { isCheaperBy } from './priceBand';
import { STORAGE_HEATER_OPERATING_POINT_C } from './smartTaskQuickTargetValues';
import type { OrderedDeferredObjective } from './priorityAllocation';
import type { TaskEvaluationReaders } from './taskEvaluationCoordinator';
import type { DeferredObjectivePlannedBucket } from './types';

// Room heating runs in one stretch. Once it has started, the goal keeps its
// target until its deadline, in periods booked at 0 kWh, and pauses only for a
// clearly cheaper booked period. This module owns that rule for the singleton
// planner, the joint allocator and the current-period check. It never asks
// whether the goal is a user task or a preparation.

/**
 * How much cheaper a booked period must be before heating that has started
 * pauses for it. Wider than `PRICE_BAND_MARGIN`, which only orders periods: a
 * pause makes the room depend on a late top-up.
 */
const PAUSE_PRICE_MARGIN = 0.15;

/** `off`: the goal is not room heating. A plan that has not started shows the stretch after its first booking. */
export type ContinuousHeating = 'off' | 'not_started' | 'started';

/** A goal at a storage heater's operating point is a water tank, which reheats on price alone. */
export const isRoomHeatingGoal = (
  device: Pick<ObjectiveDeviceInput, 'thermalDirection'> | undefined, objective: StoredObjectiveEntry,
): boolean => objective.kind === 'temperature' && device?.thermalDirection === 'heating'
  && objective.targetTemperatureC < STORAGE_HEATER_OPERATING_POINT_C;

/** One of the task's goals. The device heats once for all of them, so any goal's claimed period starts it. */
export const resolveContinuousHeating = (
  task: OrderedDeferredObjective, objective: StoredObjectiveEntry,
  readers: Pick<TaskEvaluationReaders, 'hasClaimedPeriod'>,
): ContinuousHeating => {
  if (!isRoomHeatingGoal(task.device, objective)) return 'off';
  const started = (task.groupedGoals ?? [objective])
    .some((goal) => readers.hasClaimedPeriod(task.deviceId, goal));
  return started ? 'started' : 'not_started';
};

export const isWorthPausingFor = (laterPrice: number | null, currentPrice: number | null): boolean => (
  isCheaperBy(laterPrice, currentPrice, PAUSE_PRICE_MARGIN)
);

type EnergyBooking = { startMs: number; price: number | null };

/** The rule. A goal that cannot finish on its bookings needs every period and never pauses. */
export const keepsHeating = (
  period: { endMs: number; price: number | null }, energyBookings: readonly EnergyBooking[], canFinish: boolean,
): boolean => !canFinish || !energyBookings.some((later) => (
  later.startMs >= period.endMs && isWorthPausingFor(later.price, period.price)
));

/** Book the stretch in one goal's own plan, on top of the periods it booked on price. */
export const bookContinuousHeating = <Bucket extends Omit<DeferredObjectivePlannedBucket, 'keepCharging'>>(
  buckets: readonly Bucket[], heating: ContinuousHeating, canFinish: boolean,
): readonly Bucket[] => {
  if (heating === 'off') return buckets;
  const start = heating === 'started' ? buckets[0] : buckets.find((bucket) => bucket.booked);
  if (start === undefined) return buckets;
  const energyBookings = buckets.filter((bucket) => bucket.plannedUsefulEnergyKWh > 0);
  return buckets.map((bucket) => (
    bucket.booked || bucket.startMs < start.startMs || !keepsHeating(bucket, energyBookings, canFinish)
      ? bucket : { ...bucket, booked: true }
  ));
};
