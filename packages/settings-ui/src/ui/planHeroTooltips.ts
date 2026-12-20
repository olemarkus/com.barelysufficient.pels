// Canonical tooltip copy for the Overview hero. Lives with its browser consumer;
// any future runtime log line must first establish a genuine shared consumer
// (Rule 7, `notes/ui-terminology.md`). Wording is sourced from
// `notes/ui-terminology.md` § "Reduction threshold and its
// sources" and § "Hero bar vocabulary".

import type { PlanMetaSnapshot } from './planTypes.ts';
import type {
  ActiveGridImportCeiling, CapacityPeriodMinutes, GridImportCeiling,
} from '../../../contracts/src/capacitySettings.ts';
import { capacityPeriodNoun } from './capacityPeriodCopy.ts';
import { POWER_LIMIT_NAME } from '../../../shared-domain/src/powerLimitNames.ts';
import { formatGridImportTargetKw, gridImportCeilingAxis } from '../../../shared-domain/src/settings/powerLimits.ts';

/** The setting that holds the whole-home grid import ceiling, as a label: `Main fuse` or `Grid import limit`. */
export const formatGridImportCeilingName = (ceiling: ActiveGridImportCeiling): string => {
  const name = POWER_LIMIT_NAME[gridImportCeilingAxis(ceiling)];
  return name.charAt(0).toUpperCase() + name.slice(1);
};

// When the grid target binds, the Power-now subline names the setting that sets
// the ceiling (Grid import limit or Main fuse) and the level where PELS starts
// acting. "Starts" keeps it conditional: it shows the threshold whether or not
// import has reached it.
export const formatGridImportSubline = (ceiling: GridImportCeiling, targetKw: number): string => {
  const threshold = `PELS starts reducing loads near ${formatGridImportTargetKw(targetKw)}`;
  return ceiling.kind === 'off'
    ? threshold : `${formatGridImportCeilingName(ceiling)} ${ceiling.limitKw.toFixed(1)} kW · ${threshold}`;
};

// The pacing sources that put a safe-pace marker and source clause on the hero.
// `softLimitSource` (`lib/plan/planContext.ts`) can also answer `'grid'`, when
// the grid import limit's working target binds, and `null`, when no limit is on;
// the hero shows neither as a safe pace (`notes/ui-terminology.md` § "Grid import
// limit and optional capacity control"), so callers narrow before asking here.
// (Not to be confused with `limitReason` in `homeLimitsStatus.ts`, which has a
// real four-member union including `'both'`.)
export type SafePaceSource = 'capacity' | 'daily';

export const HERO_INFO_TOOLTIP_TEXT = [
  'Power now is measured in kW — how fast electricity is being used right now.',
  'Energy this hour is measured in kWh — how much has been used so far this hour.',
  'The reduction threshold is where PELS starts reducing loads.',
  'PELS sets it from this hour\'s usage or today\'s budget.',
  'The peak demand target applies to average grid import over each hour. '
  + 'Short bursts above it can fit if the hourly average stays below the target.',
  'kW is speed. kWh is distance.',
].join(' ');

export const formatHeroInfoTooltip = (
  periodMinutes: CapacityPeriodMinutes,
  capacityEnabled: boolean,
  gridCeiling: GridImportCeiling,
): string => {
  const gridText = gridCeiling.kind === 'on'
    ? `${formatGridImportCeilingName(gridCeiling)} applies to the latest observed net power from the grid. `
      + 'PELS leaves an automatic margin and reduces flexible loads when import rises. '
      + 'Temporary overshoot is possible while meter readings and devices catch up.'
    : '';
  if (!capacityEnabled) return [
    'Power now is how fast the home draws from the grid right now, in kW.',
    gridText,
    'With the peak demand target off, your daily budget can still set a reduction threshold.',
  ].filter(Boolean).join(' ');
  const capacityText = formatCapacityHeroInfoTooltip(periodMinutes);
  return [capacityText, gridText].filter(Boolean).join(' ');
};

const formatCapacityHeroInfoTooltip = (periodMinutes: CapacityPeriodMinutes): string => {
  if (periodMinutes === 60) return HERO_INFO_TOOLTIP_TEXT;
  return [
    'Power now is measured in kW — how fast electricity is being used right now.',
    'Energy this quarter is measured in kWh — how much has been used so far this quarter.',
    'The reduction threshold is where PELS starts reducing loads.',
    'It can be set by this quarter\'s energy pace or today\'s budget pace.',
    'The peak demand target applies to average grid import over each 15-minute period.',
    'PELS aims to stay below the target minus your safety margin, '
      + 'and does not save unused energy for later in the quarter.',
    'kW is speed. kWh is distance.',
  ].join(' ');
};

// Tooltips appended after "Reduction threshold {N} kW — ", so each phrase starts in
// lowercase and uses a semicolon (not a second em-dash) as its internal
// separator. Source-specific copy mirrors `notes/ui-terminology.md`.
export const SAFE_PACE_TOOLTIP_BY_SOURCE: Record<'capacity' | 'daily', string> = {
  capacity: 'the hourly pace sets this marker; PELS starts reacting here.',
  daily: 'today\'s budget sets this marker, which may include power allowed beyond today\'s budget; '
    + 'PELS starts reacting here.',
};

// Visible on the Power-now subline, not only in the tooltip above.
//
// WHICH ceiling is binding is a house-level fact — the same one for every device
// — so from 2026-08-02 the hero owns it and the device cards stopped repeating
// it once per card (see `planCardReasonLine.ts`). That makes this the only place
// the owner can learn it, and a hover tooltip is not a place: the settings UI
// runs in a touch WebView where nothing hovers.
export const SAFE_PACE_SOURCE_BY_SOURCE: Record<'capacity' | 'daily', string> = {
  capacity: 'set by this hour\'s pace',
  daily: 'set by today\'s budget',
};

export const resolveSafePaceSourceText = (
  source: SafePaceSource,
  periodMinutes: CapacityPeriodMinutes,
): string => {
  if (source === 'capacity' && periodMinutes === 15) return 'set by this quarter\'s pace';
  return SAFE_PACE_SOURCE_BY_SOURCE[source];
};

const formatKw = (kw: number): string => `${kw.toFixed(1)} kW`;
const roundKw = (kw: number): number => Math.round(kw * 10) / 10;

const resolveSafePaceTooltipBySource = (
  source: SafePaceSource,
  periodMinutes: CapacityPeriodMinutes,
): string => {
  switch (source) {
    case 'daily':
      return SAFE_PACE_TOOLTIP_BY_SOURCE.daily;
    case 'capacity':
      return periodMinutes === 15
        ? 'the quarter-hour pace sets this marker; PELS starts reacting here.'
        : SAFE_PACE_TOOLTIP_BY_SOURCE.capacity;
    default: {
      // Exhaustiveness guard: a new SafePaceSource member must pick its
      // own tooltip above rather than silently borrowing the capacity copy.
      const exhaustive: never = source;
      void exhaustive;
      return SAFE_PACE_TOOLTIP_BY_SOURCE.capacity;
    }
  }
};

export const formatSafePaceTooltip = (
  safePaceKw: number,
  source: SafePaceSource,
  periodMinutes: CapacityPeriodMinutes,
  composition?: SafePaceComposition,
): string => {
  const detail = resolveSafePaceComposition(safePaceKw, composition);
  if (source === 'daily' && detail !== null) {
    const compositionDetail = `today's budget paces counted usage at ${formatKw(detail.budgetPaceKw)}, `
      + `plus ${formatKw(detail.projectedExemptKw)} reserved for devices allowed beyond it; `;
    return `Reduction threshold ${formatKw(safePaceKw)} — ${compositionDetail}PELS starts reacting here.`;
  }
  return `Reduction threshold ${formatKw(safePaceKw)} — ${resolveSafePaceTooltipBySource(source, periodMinutes)}`;
};

export type SafePaceComposition = {
  budgetPaceKw?: number | null;
  projectedExemptKw?: number | null;
};

const resolveSafePaceComposition = (
  safePaceKw: number,
  composition: SafePaceComposition | null | undefined,
): { budgetPaceKw: number; projectedExemptKw: number } | null => {
  const budgetPaceKw = composition?.budgetPaceKw;
  const projectedExemptKw = composition?.projectedExemptKw;
  if (
    typeof budgetPaceKw !== 'number'
    || !Number.isFinite(budgetPaceKw)
    || budgetPaceKw < 0
    || typeof projectedExemptKw !== 'number'
    || !Number.isFinite(projectedExemptKw)
    || projectedExemptKw < 0.05
    || !Number.isFinite(safePaceKw)
    || Math.abs(safePaceKw - budgetPaceKw - projectedExemptKw) > 0.11
  ) {
    return null;
  }
  const displayedSafePaceKw = roundKw(safePaceKw);
  const displayedProjectedExemptKw = roundKw(projectedExemptKw);
  return {
    budgetPaceKw: roundKw(displayedSafePaceKw - displayedProjectedExemptKw),
    projectedExemptKw: displayedProjectedExemptKw,
  };
};

export const formatSafePaceComposition = (
  safePaceKw: number,
  source: SafePaceSource,
  composition: SafePaceComposition,
): string | null => {
  if (source !== 'daily') return null;
  const detail = resolveSafePaceComposition(safePaceKw, composition);
  if (detail === null) return null;
  return `The reduction threshold includes ${formatKw(detail.projectedExemptKw)} for devices allowed `
    + `beyond today's budget; `
    + `usage counted toward today's budget is paced at ${formatKw(detail.budgetPaceKw)}.`;
};

// Energy-bar variant: the cap expressed as this hour's kWh ceiling. Appears on
// the bar that carries the "Above hard cap" judgement, so the tooltip names
// the consequence of crossing it.
// While this month's peak holds, it ties the number back to the owner's own cap.
export type HeroHardCap = Pick<PlanMetaSnapshot, 'hardCapSource' | 'hardCapLimitKw' | 'configuredHardCapLimitKw'>;

const formatCapKw = (kw: number): string => `${Number(kw.toFixed(1))} kW`;

export const formatHardCapEnergyTooltip = (
  hardCapKWh: number,
  periodMinutes: CapacityPeriodMinutes,
  hardCap: HeroHardCap,
): string => {
  const period = capacityPeriodNoun(periodMinutes);
  const base = `Peak demand target this ${period} ${hardCapKWh.toFixed(1)} kWh — `
    + `using more energy puts the average for this period above your target.`;
  if (hardCap.hardCapSource !== 'month_peak') return base;
  return `${base} Held at ${formatCapKw(hardCap.hardCapLimitKw)}, this month's highest completed quarter. `
    + `Your peak demand target of ${formatCapKw(hardCap.configuredHardCapLimitKw)} `
    + `applies again from the 1st of next month.`;
};

/** Explain an above-cap pace while an hourly capacity limit is active. */
export const formatHourlyPaceExplanation = (meta: PlanMetaSnapshot): string | null => {
  const hasHourlyCapacityPace = meta.softLimitSource === 'capacity'
    || (meta.softLimitSource === 'daily' && meta.capacitySoftLimitKw !== null);
  if (!hasHourlyCapacityPace || meta.capacityPeriodMinutes !== 60
    || meta.softLimitKw === null
    || Number(meta.softLimitKw.toFixed(1)) <= Number(meta.hardCapLimitKw.toFixed(1))) return null;
  return 'Your target is an hourly average. If you’ve used less so far, PELS can wait longer before reducing loads.';
};
