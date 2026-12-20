import type { PowerLimitCeiling } from '../../packages/contracts/src/capacitySettings';
import type { PlanningPowerCeilingRead } from '../ports/planningCeilingSchedule';
import type { DayContext } from './dailyBudgetState';

/** A constant ceiling, or the effective rate for each actual local-day bucket. */
export type DailyCapacityCeiling = PowerLimitCeiling | null | PowerLimitCeiling[];

export function ceilingForBucket(ceiling: DailyCapacityCeiling, index: number): PowerLimitCeiling | null {
  if (!Array.isArray(ceiling)) return ceiling;
  const entry = ceiling[index];
  if (entry === undefined) throw new Error('Daily capacity must cover every day bucket');
  return entry;
}

export function dailyCapacityKWh(context: DayContext, ceiling: DailyCapacityCeiling) {
  if (ceiling === null) return null;
  if (Array.isArray(ceiling)) {
    // A schedule moves the hard cap, never the grid ceiling, so every grid hour names the same limit.
    const gridLimit = ceiling.every((entry) => entry.limit !== 'capacity') ? ceiling[0]?.limit : undefined;
    const maxFittingDailyBudgetKWh = ceiling.reduce((sum, entry) => sum + entry.kw, 0);
    return { limit: gridLimit ?? 'capacity', maxFittingDailyBudgetKWh };
  }
  return { limit: ceiling.limit, maxFittingDailyBudgetKWh: ceiling.kw * context.bucketStartUtcMs.length };
}

export function readDayCapacity(
  context: DayContext,
  at: PlanningPowerCeilingRead,
): DailyCapacityCeiling {
  const entries = context.bucketStartUtcMs.map((startMs) => at(startMs, startMs + 3_600_000));
  // Enabled axes are constant throughout the immutable settings read.
  const resolved = entries.filter((entry): entry is PowerLimitCeiling => entry !== null);
  const [first] = resolved;
  if (first === undefined) return null;
  if (resolved.length !== entries.length) throw new Error('Power limit switches cannot change within a day schedule');
  return resolved.every((entry) => entry.kw === first.kw && entry.limit === first.limit) ? first : resolved;
}
