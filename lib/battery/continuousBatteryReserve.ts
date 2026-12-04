import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';
import type { HomeBatteryLevelObservation } from '../../packages/contracts/src/types';

/**
 * The discharge a battery's configured minimum reserve allows within the hour,
 * in watts. One floor per battery: it constrains economic, capacity and
 * house-covering discharge alike, whether or not its plan is enabled. An unread
 * level cannot authorize stored-energy use, so it allows none.
 */
export const continuousReserveCeilingW = (
  continuous: ContinuousBatteryPlanRead,
  level: HomeBatteryLevelObservation | undefined,
): number => {
  if (level === undefined) return 0;
  return Math.max(0, level.percent - continuous.config.minimumReservePercent)
    * continuous.config.usableCapacityKWh * 10 * Math.sqrt(continuous.config.roundTripEfficiency);
};
