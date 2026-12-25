import type { AppContext } from '../../lib/app/appContext';
import {
  configuredPlanningPowerCeilingOver, planningCeilingSchedule, resolveScheduledPowerLimits,
} from '../../lib/power/heldCapacityLimit';

type ScheduledPowerContext = Pick<AppContext,
  'capacity' | 'getTimeZone' | 'capacitySettingsStore'>;

export const readScheduledPowerLimits = (ctx: ScheduledPowerContext, nowMs: number) => resolveScheduledPowerLimits(
  ctx.capacity.scalars('planning'), ctx.capacity.monthPeak, ctx.getTimeZone(), nowMs,
  ctx.capacitySettingsStore.tariffSchedule(ctx.capacity.scalars()),
);

export const readPlanningCeilingSchedule = (ctx: AppContext, nowMs: number) => (
  planningCeilingSchedule(readScheduledPowerLimits(ctx, nowMs))
);

export const readConfiguredPlanningCeilingOver = (
  ctx: ScheduledPowerContext, nowMs: number, startMs: number, endMs: number,
) => configuredPlanningPowerCeilingOver(readScheduledPowerLimits(ctx, nowMs), startMs, endMs);
