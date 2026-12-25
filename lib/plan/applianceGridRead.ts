import type { ApplianceCapacityRead, ApplianceGridRead } from '../ports/appliance';
import type { DevicePlan } from './planTypes';

/**
 * The household constraint an appliance's start gate and last-resort pause
 * read, resolved from the newest plan for the capacity period at `nowMs`.
 *
 * - Price-only control, or Capacity limit off (`capacitySoftLimitKw` null, as
 *   the planner's period projection reads it): `no_limit`, also on a silent
 *   meter.
 * - No plan, an unmeasured build, an elapsed period only partly observed, or
 *   a plan from an earlier period: `unavailable`. The appliance waits; its
 *   latest start still holds.
 * - Otherwise the room the period has left: its budget less the planner's own
 *   projection of where it lands (`capacityPeriodProjection`), which in
 *   Simulation mode is the one live control would be on.
 *
 * `lastResortExhausted` holds only within the plan's own period.
 */
export function readApplianceGrid(plan: DevicePlan | null, nowMs: number): ApplianceGridRead {
  const periodEndMs = plan === null ? null : planPeriodEndMs(plan);
  const current = periodEndMs !== null && nowMs < periodEndMs;
  return {
    capacity: plan === null ? { kind: 'unavailable' } : readCapacity(plan, current ? periodEndMs : null),
    lastResortExhausted: current && plan?.lastResortExhausted === true,
  };
}

/** The end of the capacity period the plan was built in. */
function planPeriodEndMs({ meta, generatedAtMs }: DevicePlan): number | null {
  if (meta.operatingMode === 'price_only' || generatedAtMs === undefined) return null;
  const periodMs = meta.capacityPeriodMinutes * 60_000;
  return Math.floor(generatedAtMs / periodMs) * periodMs + periodMs;
}

function readCapacity({ meta }: DevicePlan, periodEndMs: number | null): ApplianceCapacityRead {
  if (meta.operatingMode === 'price_only' || meta.capacitySoftLimitKw === null) return { kind: 'no_limit' };
  if (!meta.powerIsMeasured || periodEndMs === null || meta.capacityPeriodProjection.kind === 'none') {
    return { kind: 'unavailable' };
  }
  return { kind: 'room', periodEndMs, roomKWh: meta.budgetKWh - meta.capacityPeriodProjection.projectedKWh };
}
