import type { ActiveGridImportCeiling } from '../../../contracts/src/capacitySettings.ts';
import { capacityPeriodEnergyKWh } from '../../../shared-domain/src/settings/capacityPeriod.ts';
import { capacityPeriodNoun } from './capacityPeriodCopy.ts';
import { gridImportCeilingLabel } from './gridImportCeilingCopy.ts';
import type { OverviewHeroInput } from './overviewHeroInput.ts';
import type { MeasuredPlanMetaSnapshot } from './planTypes.ts';

export type PhaseName = NonNullable<MeasuredPlanMetaSnapshot['unrelievedPhase']>;
const PHASE_NAMES: readonly PhaseName[] = ['L1', 'L2', 'L3'];

/** The one gauge the hero shows: a figure against the limit that matters now. */
export type HeroGauge = {
  /** What the gauge measures, and for power which limit it is drawn against. */
  kind: 'power_threshold' | 'power_ceiling' | 'phase' | 'period_used' | 'period_projected';
  amount: number;
  /** Decimals the amount and its limit are printed with. */
  decimals: 0 | 1 | 2;
  unit: string;
  /** `null` with no limit to draw the amount against. */
  limit: { amount: number; text: string } | null;
};

/** What the hero says: the answer, its reason or the owner's action, and the gauge behind it. */
export type HeroSituation = {
  /** A limit is exceeded and PELS has nothing left to turn down, or is only simulating. */
  needsOwner: boolean;
  heading: string;
  support: string | null;
  gauge: HeroGauge;
};

/** Where this hour (or quarter) lands, under the gauge while another limit holds it. */
export type HeroPeriod = {
  label: string; text: string; used: number; projected: number; limit: number;
  /** Heading past the hour's share of today's budget, by the printed figures. */
  overBudget: boolean;
};

const isPrintedOver = (amount: number, limit: number, decimals: number): boolean => (
  Number(amount.toFixed(decimals)) > Number(limit.toFixed(decimals))
);

/** Whether the gauge prints more than its limit, so "over" never contradicts the figures beside it. */
export const isGaugeOver = ({ amount, limit, decimals }: HeroGauge): boolean => (
  limit !== null && isPrintedOver(amount, limit.amount, decimals)
);

const buildPowerGauge = (
  kind: 'power_threshold' | 'power_ceiling', totalKw: number, limit: HeroGauge['limit'],
): HeroGauge => (
  // The meter's net figure: negative while the home exports, when no import limit applies.
  totalKw < 0
    ? { kind, amount: -totalKw, decimals: 1, unit: 'kW exported now', limit: null }
    : { kind, amount: totalKw, decimals: 1, unit: 'kW now', limit }
);

/** Power now against the whole-home ceiling (Main fuse or Grid import limit). */
export const ceilingGauge = (totalKw: number, ceiling: ActiveGridImportCeiling): HeroGauge => (
  buildPowerGauge('power_ceiling', totalKw, {
    amount: ceiling.limitKw, text: `${gridImportCeilingLabel(ceiling)} ${ceiling.limitKw.toFixed(1)} kW`,
  })
);

/** Power now against whichever limit binds: the ceiling itself, or where PELS starts reducing. */
export const powerGauge = ({
  totalKw, softLimitKw, softLimitSource, gridImportCeiling,
}: MeasuredPlanMetaSnapshot): HeroGauge => {
  if (softLimitSource === 'grid' && gridImportCeiling.kind === 'on') return ceilingGauge(totalKw, gridImportCeiling);
  return buildPowerGauge('power_threshold', totalKw, softLimitKw === null ? null : {
    amount: softLimitKw, text: `Reduces near ${softLimitKw.toFixed(1)} kW`,
  });
};

/**
 * One phase's current against the main fuse. The amps come with the power
 * payload, not the plan, so they can be missing for a phase the plan names: the
 * power gauge then stands in.
 */
export const phaseGauge = (
  { meta, phaseLoad }: OverviewHeroInput, phase: PhaseName, direction: 'import' | 'export',
): HeroGauge => {
  const load = phaseLoad.state === 'phases' ? phaseLoad.phases.find((entry) => entry.phase === phase) : undefined;
  if (phaseLoad.state !== 'phases' || load === undefined || (load.exporting === true) !== (direction === 'export')) {
    return powerGauge(meta);
  }
  return {
    kind: 'phase',
    amount: load.amps,
    decimals: 0,
    unit: direction === 'export' ? `A exported on ${phase}` : `A on ${phase}`,
    limit: { amount: phaseLoad.fuseAmps, text: `Main fuse ${phaseLoad.fuseAmps} A` },
  };
};

/** The importing phase furthest over the main fuse, by the printed amperes. */
export const findOverloadedPhase = (input: OverviewHeroInput): PhaseName | undefined => (
  PHASE_NAMES
    .map((phase) => ({ phase, gauge: phaseGauge(input, phase, 'import') }))
    .filter(({ gauge }) => gauge.kind === 'phase' && isGaugeOver(gauge))
    .sort((a, b) => b.gauge.amount - a.gauge.amount)[0]?.phase
);

// A quarter's energy is a fourth of an hour's, so it takes one more decimal to read.
const periodDecimals = ({ capacityPeriodMinutes }: MeasuredPlanMetaSnapshot): 1 | 2 => (
  capacityPeriodMinutes === 15 ? 2 : 1
);

const periodTargetKWh = ({ hardCapLimitKw, capacityPeriodMinutes }: MeasuredPlanMetaSnapshot): number => (
  capacityPeriodEnergyKWh(hardCapLimitKw, capacityPeriodMinutes)
);

const buildPeriodGauge = (
  kind: 'period_used' | 'period_projected', meta: MeasuredPlanMetaSnapshot, amount: number,
): HeroGauge => {
  const target = periodTargetKWh(meta);
  const decimals = periodDecimals(meta);
  return {
    kind,
    amount,
    decimals,
    unit: kind === 'period_used' ? 'kWh used' : 'kWh expected',
    limit: { amount: target, text: `Target ${target.toFixed(decimals)} kWh` },
  };
};

/** The period's energy so far against the peak demand target. */
export const usedEnergyGauge = (meta: MeasuredPlanMetaSnapshot): HeroGauge => (
  buildPeriodGauge('period_used', meta, meta.usedKWh)
);

/** Where the period's energy is heading against the peak demand target. */
export const projectedEnergyGauge = (meta: MeasuredPlanMetaSnapshot, projectedKWh: number): HeroGauge => (
  buildPeriodGauge('period_projected', meta, projectedKWh)
);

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
