import type { ActiveGridImportCeiling } from '../../../contracts/src/capacitySettings';
import type { SettingsUiMeasuredPlanMetaSnapshot } from '../../../contracts/src/settingsUi/plan';
import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power';
import { gridImportCeilingLabel } from '../powerLimitNames';
import { capacityPeriodEnergyKWh } from '../settings/capacityPeriod';

export type PhaseName = NonNullable<SettingsUiMeasuredPlanMetaSnapshot['unrelievedPhase']>;
const PHASE_NAMES: readonly PhaseName[] = ['L1', 'L2', 'L3'];

/** What a phase's gauge is drawn from: its amperes, and the plan's power behind them. */
type PhaseGaugeSource = { meta: SettingsUiMeasuredPlanMetaSnapshot; phaseLoad: SettingsUiPhaseLoad };

/** The one gauge a surface shows: a figure against the limit that matters now. */
export type LimitGauge = {
  /** What the gauge measures, and for power which limit it is drawn against. */
  kind: 'power_threshold' | 'power_ceiling' | 'phase' | 'period_used' | 'period_projected';
  amount: number;
  /** Decimals the amount and its limit are printed with. */
  decimals: 0 | 1 | 2;
  unit: string;
  /** `null` with no limit to draw the amount against. */
  limit: { amount: number; text: string } | null;
};

/** Judged by the figures as printed. */
export const isPrintedOver = (amount: number, limit: number, decimals: number): boolean => (
  Number(amount.toFixed(decimals)) > Number(limit.toFixed(decimals))
);

/** The gauge's figure as printed. */
export const formatGaugeAmount = ({ amount, decimals }: LimitGauge): string => amount.toFixed(decimals);

/** Whether the gauge prints more than its limit, so "over" never contradicts the figures beside it. */
export const isGaugeOver = ({ amount, limit, decimals }: LimitGauge): boolean => (
  limit !== null && isPrintedOver(amount, limit.amount, decimals)
);

const buildPowerGauge = (
  kind: 'power_threshold' | 'power_ceiling', totalKw: number, limit: LimitGauge['limit'],
): LimitGauge => (
  // The meter's net figure: negative while the home exports, when no import limit applies.
  totalKw < 0
    ? { kind, amount: -totalKw, decimals: 1, unit: 'kW exported now', limit: null }
    : { kind, amount: totalKw, decimals: 1, unit: 'kW now', limit }
);

/** Power now against the whole-home ceiling (Main fuse or Grid import limit). */
export const ceilingGauge = (totalKw: number, ceiling: ActiveGridImportCeiling): LimitGauge => (
  buildPowerGauge('power_ceiling', totalKw, {
    amount: ceiling.limitKw, text: `${gridImportCeilingLabel(ceiling)} ${ceiling.limitKw.toFixed(1)} kW`,
  })
);

/** Power now against the point near which PELS starts reducing, whichever limit sets it. */
export const thresholdGauge = (
  { totalKw, softLimitKw }: Pick<SettingsUiMeasuredPlanMetaSnapshot, 'totalKw' | 'softLimitKw'>,
): LimitGauge => (
  buildPowerGauge('power_threshold', totalKw, softLimitKw === null ? null : {
    amount: softLimitKw, text: `Reduces near ${softLimitKw.toFixed(1)} kW`,
  })
);

/** Power now against whichever limit binds: the ceiling itself, or where PELS starts reducing. */
export const powerGauge = (meta: SettingsUiMeasuredPlanMetaSnapshot): LimitGauge => {
  const { totalKw, softLimitSource, gridImportCeiling } = meta;
  return softLimitSource === 'grid' && gridImportCeiling.kind === 'on'
    ? ceilingGauge(totalKw, gridImportCeiling) : thresholdGauge(meta);
};

/**
 * One phase's current against the main fuse. The amps come with the power
 * payload, not the plan, so they can be missing for a phase the plan names: the
 * power gauge then stands in.
 */
export const phaseGauge = (
  { meta, phaseLoad }: PhaseGaugeSource, phase: PhaseName, direction: 'import' | 'export',
): LimitGauge => {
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
export const findOverloadedPhase = (input: PhaseGaugeSource): PhaseName | undefined => (
  PHASE_NAMES
    .map((phase) => ({ phase, gauge: phaseGauge(input, phase, 'import') }))
    .filter(({ gauge }) => gauge.kind === 'phase' && isGaugeOver(gauge))
    .sort((a, b) => b.gauge.amount - a.gauge.amount)[0]?.phase
);

// A quarter's energy is a fourth of an hour's, so it takes one more decimal to read.
export const periodDecimals = ({ capacityPeriodMinutes }: SettingsUiMeasuredPlanMetaSnapshot): 1 | 2 => (
  capacityPeriodMinutes === 15 ? 2 : 1
);

/** The peak demand target as one capacity period's energy. */
export const periodTargetKWh = (
  { hardCapLimitKw, capacityPeriodMinutes }: SettingsUiMeasuredPlanMetaSnapshot,
): number => (
  capacityPeriodEnergyKWh(hardCapLimitKw, capacityPeriodMinutes)
);

const buildPeriodGauge = (
  kind: 'period_used' | 'period_projected', meta: SettingsUiMeasuredPlanMetaSnapshot, amount: number,
): LimitGauge => {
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
export const usedEnergyGauge = (meta: SettingsUiMeasuredPlanMetaSnapshot): LimitGauge => (
  buildPeriodGauge('period_used', meta, meta.usedKWh)
);

/** Where the period's energy is heading against the peak demand target. */
export const projectedEnergyGauge = (meta: SettingsUiMeasuredPlanMetaSnapshot, projectedKWh: number): LimitGauge => (
  buildPeriodGauge('period_projected', meta, projectedKWh)
);
