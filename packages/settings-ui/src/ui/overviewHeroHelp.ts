// Help behind the Overview hero's info icon: what the figures mean, true on any
// day. Live state belongs in the hero or its Details
// (`notes/overview-hero-spec.md`). Wording follows `notes/ui-terminology.md`
// § "Reduction threshold and its sources" and § "Hero bar vocabulary".

import type { CapacityPeriodMinutes } from '../../../contracts/src/capacitySettings.ts';
import { gridImportCeilingLabel } from '../../../shared-domain/src/powerLimitNames.ts';
import type { PlanMetaSnapshot } from './planTypes.ts';

const HOURLY_HELP = [
  'The kW figure is how fast electricity is being used right now. The kWh figure is this hour\'s energy.',
  'Reduces near is the reduction threshold, where PELS starts reducing loads.',
  'PELS sets it from this hour\'s usage or today\'s budget.',
  'The peak demand target is an hourly average. If you\'ve used less so far, '
    + 'PELS can wait longer before reducing loads.',
  'kW is speed. kWh is distance.',
].join(' ');

const QUARTER_HELP = [
  'The kW figure is how fast electricity is being used right now. The kWh figure is this quarter\'s energy.',
  'Reduces near is the reduction threshold, where PELS starts reducing loads.',
  'PELS sets it from this quarter\'s usage or today\'s budget.',
  'The peak demand target is an average over each 15-minute period.',
  'PELS aims to stay below the target minus your safety margin, '
    + 'and does not save unused energy for later in the quarter.',
  'kW is speed. kWh is distance.',
].join(' ');

const PEAK_TARGET_HELP: Record<CapacityPeriodMinutes, string> = { 15: QUARTER_HELP, 60: HOURLY_HELP };

const NO_PEAK_TARGET_HELP = 'The kW figure is how fast the home draws from the grid right now. '
  + 'With the peak demand target off, your daily budget can still set a reduction threshold.';

const formatMonthPeakHelp = ({ configuredHardCapLimitKw }: PlanMetaSnapshot): string => (
  'The target follows this month\'s highest completed quarter. '
  + `Your own target of ${Number(configuredHardCapLimitKw.toFixed(1))} kW applies again from the 1st of next month.`
);

export const formatHeroHelp = (meta: PlanMetaSnapshot): string => {
  const ceiling = meta.gridImportCeiling;
  const hasPeakTarget = meta.capacitySoftLimitKw !== null;
  return [
    hasPeakTarget ? PEAK_TARGET_HELP[meta.capacityPeriodMinutes] : NO_PEAK_TARGET_HELP,
    ...(hasPeakTarget && meta.hardCapSource === 'month_peak' ? [formatMonthPeakHelp(meta)] : []),
    ...(ceiling.kind === 'on' ? [
      `${gridImportCeilingLabel(ceiling)} applies to the latest observed net power from the grid. `
      + 'PELS leaves an automatic margin and reduces flexible loads when import rises. '
      + 'Temporary overshoot is possible while meter readings and devices catch up.',
    ] : []),
  ].join(' ');
};
