import { isPrintedOver, periodDecimals, periodTargetKWh } from '../../../shared-domain/src/powerSituation/gauge.ts';
import { capacityPeriodNoun } from '../../../shared-domain/src/settings/capacityPeriod.ts';
import type { MeasuredPlanMetaSnapshot } from './planTypes.ts';

/** Where this hour (or quarter) lands, under the gauge while another limit holds it. */
export type HeroPeriod = {
  label: string; text: string; used: number; projected: number; limit: number;
  /** Heading past the hour's share of today's budget, by the printed figures. */
  overBudget: boolean;
};

/** Room for devices allowed beyond today's budget, below which none is running. */
export const hasLoadBeyondBudget = ({ projectedExemptKw }: MeasuredPlanMetaSnapshot): boolean => (
  (projectedExemptKw ?? 0) >= 0.05
);

/**
 * `null` without a trajectory: the peak demand target is off, or the period is
 * only partly observed. Drawn against the target, or against the hour's share of
 * today's budget while that paces the hour. A quarter has no share of its own,
 * and the projection includes devices allowed beyond the budget, so neither is
 * judged against it. In Simulation mode both figures follow the period as live
 * control would have it.
 */
export const resolveHeroPeriod = (meta: MeasuredPlanMetaSnapshot): HeroPeriod | null => {
  const projection = meta.capacityPeriodProjection;
  if (projection.kind === 'none') return null;
  const againstBudget = meta.softLimitSource === 'daily' && meta.capacityPeriodMinutes === 60
    && !hasLoadBeyondBudget(meta) && !projection.overHardCap;
  const limit = againstBudget ? meta.hourBudgetKWh : periodTargetKWh(meta);
  if (limit <= 0) return null;
  const decimals = periodDecimals(meta);
  const verb = meta.withControlOn === undefined ? 'Heading' : 'Would head';
  const { projectedKWh: projected } = projection;
  return {
    label: `This ${capacityPeriodNoun(meta.capacityPeriodMinutes)}`,
    text: `${verb} for ${projected.toFixed(decimals)} of ${limit.toFixed(decimals)} kWh`,
    used: meta.withControlOn?.usedKWh ?? meta.usedKWh,
    projected,
    limit,
    overBudget: againstBudget && isPrintedOver(projected, limit, decimals),
  };
};
