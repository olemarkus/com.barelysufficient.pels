import { configuredPlanningPowerCeilingOver, type ScheduledPowerLimits } from '../../lib/power/heldCapacityLimit';

/** Test port for the configured (possibly time-dependent) planning ceiling. */
export const configuredCeilingRead = (limits: ScheduledPowerLimits) => (startMs: number, endMs: number) => (
  configuredPlanningPowerCeilingOver(limits, startMs, endMs)
);
