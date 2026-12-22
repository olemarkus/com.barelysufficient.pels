import { capacityPeriodEnergyKWh } from '../../packages/shared-domain/src/settings/capacityPeriod';
import type { CapacityPeriodProjection } from '../../packages/contracts/src/settingsUi/plan';
import type { PlanMetaBase } from './planTypes';

// Projected end-of-period billed import from the live draw: what the capacity
// period (hour or quarter) lands at if the current power holds. Export
// contributes zero, matching the import-only tracker; it cannot subtract energy
// already billed. Floored at zero because every consumer treats "projected" as
// a used-energy figure.
export const computeProjectedPeriodEnergyKWh = (
  usedKWh: number,
  drawKw: number,
  minutesRemaining: number,
): number => Math.max(0, usedKWh + (Math.max(0, drawKw) * minutesRemaining) / 60);

// "Above hard cap": is this period on pace to land past the cap's period kWh?
// Strict `>`: a projection exactly at the cap holds the step.
export const isProjectedOverHardCap = (projectedKWh: number, hardCapKWh: number): boolean => (
  projectedKWh > hardCapKWh
);

/**
 * The ONE "above the peak demand target" judgement, resolved per plan build
 * from the planner's unrounded figures and published on the measured meta
 * (`PlanMeasuredMetaFields.capacityPeriodProjection`). The `pels_status` blob
 * (headroom widget) and the Overview hero both read this result, so they
 * cannot disagree near the boundary.
 *
 * A trajectory, never instantaneous kW against the cap: the cap is an average
 * tariff-step ceiling, and no control path treats a momentary excursion as a
 * breach to correct directly (`notes/ui-terminology.md` § "Hard cap is a
 * capacity-period ceiling"). No trajectory while Capacity limit is off or the
 * period's elapsed energy is only partly observed. In Simulation mode the
 * trajectory is the one live control would be on (`withControlOn`).
 */
export function resolveCapacityPeriodProjection(meta: Pick<PlanMetaBase,
  | 'capacitySoftLimitKw' | 'capacityPeriodCoverageComplete' | 'capacityPeriodMinutes' | 'hardCapLimitKw'
  | 'usedKWh' | 'totalKw' | 'minutesRemaining' | 'withControlOn'>): CapacityPeriodProjection {
  if (meta.capacitySoftLimitKw === null || !meta.capacityPeriodCoverageComplete) return { kind: 'none' };
  const basis = meta.withControlOn ?? { usedKWh: meta.usedKWh, drawKw: meta.totalKw };
  const projectedKWh = computeProjectedPeriodEnergyKWh(basis.usedKWh, basis.drawKw, meta.minutesRemaining);
  return {
    kind: 'projected',
    projectedKWh,
    overHardCap: isProjectedOverHardCap(
      projectedKWh,
      capacityPeriodEnergyKWh(meta.hardCapLimitKw, meta.capacityPeriodMinutes),
    ),
  };
}
