import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power.ts';
import { gridImportCeilingLabel } from '../../../shared-domain/src/powerLimitNames.ts';
import type { PlanDeviceGroups } from '../../../shared-domain/src/powerSituation/deviceGroups.ts';
import type { LimitGauge } from '../../../shared-domain/src/powerSituation/gauge.ts';
import type { PowerSituation } from '../../../shared-domain/src/powerSituation/situation.ts';
import type { OverviewHeroInput } from './overviewHeroInput.ts';
import { hasLoadBeyondBudget } from './overviewHeroPeriod.ts';
import type { MeasuredPlanMetaSnapshot, PlanDeviceSnapshot } from './planTypes.ts';
import { formatSolarNow } from './solarNow.ts';

/** One live value behind the hero's Details row. Help text belongs in the info tooltip instead. */
export type HeroDetail = { label: string; value: string };

const kw = (value: number): string => `${value.toFixed(1)} kW`;
const row = (label: string, value: string | null): HeroDetail[] => (value === null ? [] : [{ label, value }]);

const names = (devices: readonly PlanDeviceSnapshot[]): string | null => (
  devices.length === 0 ? null : devices.map(({ name }) => formatDisplayDeviceName(name)).join(', ')
);

const heldLabel = (dryRun: boolean, needsOwner: boolean): string => {
  if (dryRun) return 'Would hold back';
  return needsOwner ? 'Already limited' : 'Holding back';
};

const deviceRows = (
  { dryRun }: OverviewHeroInput, devices: PlanDeviceGroups, needsOwner: boolean,
): HeroDetail[] => [
  ...row(heldLabel(dryRun, needsOwner), names(devices.held)),
  ...row('Power-limit control off', names(devices.controlOff)),
  ...devices.batteries.flatMap((battery) => (
    row(battery.name, `${dryRun ? 'Would supply' : 'Supplying'} ${kw(battery.kw)}`)
  )),
  ...row(dryRun ? 'Would come back' : 'Coming back', names(devices.returning)),
  ...row(dryRun ? 'Would wait for smart task' : 'Waiting for smart task', names(devices.waitingForTask)),
  ...row(dryRun ? 'Would hold until ready-by time' : 'Held until ready-by time', names(devices.doneWithTask)),
  ...row(dryRun ? 'Would wait for solar' : 'Waiting for solar', names(devices.waitingForSolar)),
];

const formatPhases = (load: SettingsUiPhaseLoad): string | null => {
  if (load.state !== 'phases') return null;
  const phases = load.phases.map(({ phase, amps, exporting }) => (
    `${phase} ${exporting === true ? '−' : ''}${Math.round(amps)}`
  ));
  return `${phases.join(' · ')} A`;
};

// Background is the rest of the printed total, so the pair always adds up to it.
// A home PELS only observes has no managed share to show, and an exporting home
// has no import to split.
const splitRows = ({ meta, devices }: OverviewHeroInput): HeroDetail[] => {
  if (meta.totalKw < 0 || !devices.some(({ controllable }) => controllable)) return [];
  const managedKw = Math.max(0, Math.min(meta.totalKw, meta.controlledKw));
  return [...row('Managed devices', kw(managedKw)), ...row('Background', kw(meta.totalKw - managedKw))];
};

/** The limits the gauge is not drawn against. */
const limitRows = (meta: MeasuredPlanMetaSnapshot, gauge: LimitGauge): HeroDetail[] => {
  const ceiling = meta.gridImportCeiling;
  const shows = (kind: LimitGauge['kind']): boolean => gauge.kind === kind && gauge.limit !== null;
  return [
    ...row('Reduces near', meta.softLimitKw === null || shows('power_threshold') ? null : kw(meta.softLimitKw)),
    // Part of today's budget threshold is room for devices allowed beyond the budget.
    ...row('Allowed beyond budget', meta.softLimitSource === 'daily' && hasLoadBeyondBudget(meta)
      ? kw(meta.projectedExemptKw ?? 0) : null),
    ...(ceiling.kind === 'off' || shows('power_ceiling')
      ? [] : row(gridImportCeilingLabel(ceiling), kw(ceiling.limitKw))),
  ];
};

/** The house's power, and the energy so far, when the gauge shows something else. */
const gaugeComplement = (meta: MeasuredPlanMetaSnapshot, { kind, decimals }: LimitGauge): HeroDetail[] => {
  if (kind === 'power_threshold' || kind === 'power_ceiling') return [];
  const power = meta.totalKw < 0 ? `${kw(-meta.totalKw)} exported` : kw(meta.totalKw);
  return [
    ...row('Used so far', kind === 'period_projected' ? `${meta.usedKWh.toFixed(decimals)} kWh` : null),
    ...row('Power now', power),
  ];
};

const targetRows = ({ meta, context }: OverviewHeroInput): HeroDetail[] => [
  ...row('Peak demand target', meta.capacitySoftLimitKw !== null && meta.hardCapSource === 'month_peak'
    ? `${kw(meta.hardCapLimitKw)}, this month’s peak` : null),
  ...row('Tariff', context.peakHoursTarget ?? null),
];

export const buildHeroDetails = (
  input: OverviewHeroInput, devices: PlanDeviceGroups, situation: PowerSituation,
): HeroDetail[] => {
  const { meta } = input;
  const { needsOwner, support, gauge } = situation;
  return [
    ...deviceRows(input, devices, needsOwner),
    ...gaugeComplement(meta, gauge),
    ...row('Phases', formatPhases(input.phaseLoad)),
    ...splitRows(input),
    ...row('Solar now', input.solarNow === null ? null : formatSolarNow(input.solarNow)),
    ...limitRows(meta, gauge),
    ...targetRows(input),
    // Already on the card when nothing else fills its second line, and no time
    // to plan ahead while the owner is needed now.
    ...row('Cheapest hour ahead', support === null || needsOwner ? null : input.cheapestHour),
  ];
};
