import type { ContinuousBatteryPlanRead } from '../../packages/contracts/src/continuousBatteryPlan';
import type { HomeBatteryLevelObservation } from '../../packages/contracts/src/types';

/**
 * The discharge a battery's configured minimum reserve allows, in watts. One
 * floor per battery: it constrains economic, capacity and house-covering
 * discharge alike, whether or not its plan is enabled.
 *
 * With planning on, the reserve also bounds discharge to the stored energy
 * above it within the hour, from the plan's usable capacity, and an unread
 * level allows none. With planning off, the owner has set no usable capacity,
 * so the reserve is a floor only: above it the battery's delivery ceiling
 * stands, at or below it the battery delivers nothing, and an unread level
 * leaves the delivery ceiling in place.
 */
export const continuousReserveCeilingW = (
  continuous: ContinuousBatteryPlanRead,
  level: HomeBatteryLevelObservation | undefined,
  deliveryCeilingW: number,
): number => {
  const { config } = continuous;
  if (!config.enabled) {
    if (level === undefined) return deliveryCeilingW;
    return level.percent > config.minimumReservePercent ? deliveryCeilingW : 0;
  }
  if (level === undefined) return 0;
  return Math.max(0, level.percent - config.minimumReservePercent)
    * config.usableCapacityKWh * 10 * Math.sqrt(config.roundTripEfficiency);
};
