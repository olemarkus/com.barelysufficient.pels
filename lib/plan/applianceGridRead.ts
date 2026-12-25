import type { ApplianceGridRead } from '../ports/appliance';
import type { DevicePlan } from './planTypes';

/**
 * The household constraint an appliance's start, resume and last-resort pause
 * read, resolved from the newest plan for the capacity period at `nowMs`.
 *
 * - Price-only control: `no_limit`. There is no meter to judge room on, so
 *   price alone decides.
 * - No plan, an unmeasured build, or a plan from an earlier period:
 *   `unavailable`. The appliance waits; its latest start still holds.
 * - Otherwise the verdicts the plan's restore pass gave the requests it saw
 *   (`DevicePlan.applianceVerdicts`), admitted under the tightest live limit
 *   like a last-resort start, or without one when no limit is on.
 *
 * `lastResortExhausted` holds only within the plan's own period.
 */
export function readApplianceGrid(plan: DevicePlan | null, nowMs: number): ApplianceGridRead {
  if (plan?.meta.operatingMode === 'price_only') return { room: { kind: 'no_limit' }, lastResortExhausted: false };
  const periodEndMs = plan === null ? null : planPeriodEndMs(plan);
  const current = plan !== null && periodEndMs !== null && nowMs < periodEndMs;
  return {
    room: current && plan.meta.powerIsMeasured
      ? { kind: 'judged', verdicts: plan.applianceVerdicts ?? [] } : { kind: 'unavailable' },
    lastResortExhausted: current && plan.lastResortExhausted === true,
  };
}

/** The end of the capacity period the plan was built in. */
function planPeriodEndMs({ meta, generatedAtMs }: DevicePlan): number | null {
  if (meta.operatingMode === 'price_only' || generatedAtMs === undefined) return null;
  const periodMs = meta.capacityPeriodMinutes * 60_000;
  return Math.floor(generatedAtMs / periodMs) * periodMs + periodMs;
}
