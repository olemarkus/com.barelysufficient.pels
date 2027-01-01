import type {
  SettingsUiMeasuredPlanMetaSnapshot, SettingsUiPlanDeviceSnapshot,
} from '../../../contracts/src/settingsUi/plan';
import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power';
import { formatDisplayDeviceName } from '../displayDeviceName';
import { gridImportCeilingName } from '../powerLimitNames';
import { capacityPeriodNoun } from '../settings/capacityPeriod';
import { formatDeviceCount, type PlanDeviceGroups } from './deviceGroups';
import {
  ceilingGauge, findOverloadedPhase, isGaugeOver, phaseGauge, powerGauge, projectedEnergyGauge,
  usedEnergyGauge, type LimitGauge, type PhaseName,
} from './gauge';

// The one answer for a home's power limits, for every limit alike: PELS is
// handling it, or the owner is needed. Only the last is alarming. The Overview
// hero and the Available power widget both say it, so they cannot disagree
// (`notes/overview-hero-spec.md`).

/**
 * `meta` is the MEASURED variant: nothing is said about a cycle without a
 * reading, so nothing here has a "maybe there is no power" case.
 */
export type PowerSituationInput = {
  meta: SettingsUiMeasuredPlanMetaSnapshot;
  devices: readonly SettingsUiPlanDeviceSnapshot[];
  phaseLoad: SettingsUiPhaseLoad;
  dryRun: boolean;
};

/** What a home's limits come to right now: the answer, its reason or the owner's action, and the gauge behind it. */
export type PowerSituation = {
  /** A limit is exceeded and PELS has nothing left to turn down, or is only simulating. */
  needsOwner: boolean;
  heading: string;
  support: string | null;
  gauge: LimitGauge;
};

type Resolver = (input: PowerSituationInput, devices: PlanDeviceGroups) => PowerSituation | null;

/** An answer that asks nothing of the owner: a limit is fine, or PELS is handling it. */
export const calm = (heading: string, support: string | null, gauge: LimitGauge): PowerSituation => (
  { needsOwner: false, heading, support, gauge }
);
const alarm = (heading: string, support: string, gauge: LimitGauge): PowerSituation => (
  { needsOwner: true, heading, support, gauge }
);

const SIMULATION_CHANGES_NOTHING = 'Simulation is on, so PELS changes nothing.';

/** What the owner can do once PELS has nothing left to turn down. */
const formatOwnerAction = ({ controlOff }: PlanDeviceGroups): string => {
  const [only] = controlOff;
  if (only === undefined) return 'Turn off other appliances.';
  const target = controlOff.length === 1 ? formatDisplayDeviceName(only.name) : formatDeviceCount(controlOff.length);
  return `Turn off other appliances, or turn Power-limit control back on for ${target}.`;
};

const holdingHeading = ({ dryRun }: PowerSituationInput, { held }: PlanDeviceGroups): string => {
  if (held.length > 0) return `${dryRun ? 'Would hold' : 'Holding'} back ${formatDeviceCount(held.length)}`;
  return dryRun ? 'Would ease devices off' : 'Easing devices off';
};

/** Why PELS acts on a phase: to keep it under the fuse, or to get it back there. */
const formatPhaseReason = (phase: PhaseName, gauge: LimitGauge): string => (
  gauge.kind === 'phase' && isGaugeOver(gauge)
    ? `To get ${phase} back under your main fuse` : `To keep ${phase} under your main fuse`
);

const TODAYS_BUDGET_REASON = 'To stay within today’s budget';
const PEAK_TARGET_REASON = 'To stay under your peak demand target';

/** Why PELS holds devices or runs a battery: the limit that binds this cycle. */
const bindingLimitReason = (
  { softLimitSource, gridImportCeiling }: SettingsUiMeasuredPlanMetaSnapshot,
): string | null => {
  switch (softLimitSource) {
    case 'capacity': return PEAK_TARGET_REASON;
    case 'daily': return TODAYS_BUDGET_REASON;
    case 'grid':
      return gridImportCeiling.kind === 'on' ? `To stay under your ${gridImportCeilingName(gridImportCeiling)}` : null;
    default: return null;
  }
};

// The planner names a phase only once nothing managed can relieve it, and it
// aims below the fuse: the phase can be near the fuse without being over it.
// Simulation relieves nothing, so there any phase over the fuse counts.
const resolvePhaseWithoutRelief: Resolver = (input) => {
  const { dryRun } = input;
  const phase = (dryRun ? findOverloadedPhase(input) : undefined) ?? input.meta.unrelievedPhase;
  if (phase === undefined) return null;
  const gauge = phaseGauge(input, phase, 'import');
  const action = `Turn off appliances on ${phase}.`;
  return gauge.kind === 'phase' && isGaugeOver(gauge)
    ? alarm(`${phase} is over your main fuse`, dryRun ? SIMULATION_CHANGES_NOTHING : action, gauge)
    : calm(`${phase} is close to your main fuse`, action, gauge);
};

const resolveGridImport: Resolver = (input, devices) => {
  const { meta, dryRun } = input;
  const { gridImportCeiling: ceiling, gridImportTargetKw: targetKw } = meta;
  if (ceiling.kind === 'off' || targetKw === null) return null;
  const gauge = ceilingGauge(meta.totalKw, ceiling);
  const over = isGaugeOver(gauge);
  // Simulation is judged as its plan is, with control on, until the home really is over.
  const importKw = meta.withControlOn?.drawKw ?? meta.totalKw;
  if (!over && importKw <= targetKw) return null;
  const name = gridImportCeilingName(ceiling);
  if (over && dryRun) return alarm(`Over your ${name}`, SIMULATION_CHANGES_NOTHING, gauge);
  if (meta.reliefExhausted) {
    const action = formatOwnerAction(devices);
    return over ? alarm(`Over your ${name}`, action, gauge) : calm(`Close to your ${name}`, action, gauge);
  }
  return calm(holdingHeading(input, devices), `To ${over ? 'get back' : 'stay'} under your ${name}`, gauge);
};

// A trajectory: the period's energy against the target, never kW now against it
// (`notes/ui-terminology.md` § "Peak demand target is a capacity-period ceiling").
const resolvePeakTarget: Resolver = (input, devices) => {
  const { meta, dryRun } = input;
  const projection = meta.capacityPeriodProjection;
  if (projection.kind === 'none') return null;
  const used = usedEnergyGauge(meta);
  if (isGaugeOver(used)) {
    const period = capacityPeriodNoun(meta.capacityPeriodMinutes);
    const heading = `Over your target this ${period}`;
    if (dryRun) return alarm(heading, SIMULATION_CHANGES_NOTHING, used);
    return meta.reliefExhausted
      ? alarm(heading, formatOwnerAction(devices), used)
      : calm(heading, `Keeping the rest of the ${period} low`, used);
  }
  const projected = projectedEnergyGauge(meta, projection.projectedKWh);
  if (!projection.overHardCap || !isGaugeOver(projected)) return null;
  // The simulated projection already has every device turned down that would be.
  if (dryRun) return alarm('Would head over your target', formatOwnerAction(devices), projected);
  return meta.reliefExhausted
    ? alarm('Heading over your target', formatOwnerAction(devices), projected)
    : calm(holdingHeading(input, devices), PEAK_TARGET_REASON, powerGauge(meta));
};

const resolvePhaseExport: Resolver = (input) => {
  const { meta: { exportPhase: phase, easingExport }, dryRun } = input;
  if (phase === undefined) return null;
  const gauge = phaseGauge(input, phase, 'export');
  const over = gauge.kind === 'phase' && isGaugeOver(gauge);
  if (over && dryRun) return alarm(`${phase} is exporting over your main fuse`, SIMULATION_CHANGES_NOTHING, gauge);
  if (easingExport) {
    return calm(dryRun ? 'Would ease back export' : 'Easing back export', formatPhaseReason(phase, gauge), gauge);
  }
  const action = `Turn on appliances on ${phase}.`;
  return over
    ? alarm(`${phase} is exporting over your main fuse`, action, gauge)
    : calm(`${phase} is exporting close to your main fuse`, action, gauge);
};

/** The phase holding every held device; a mixed hold is the house's. */
const resolveHoldingPhase = ({ held }: PlanDeviceGroups): PhaseName | undefined => {
  const phases = new Set(held.map(({ status }) => status.heldForPhase));
  return phases.size === 1 ? [...phases][0] : undefined;
};

const resolveHolding: Resolver = (input, devices) => {
  if (devices.held.length === 0) return null;
  const heading = holdingHeading(input, devices);
  const phase = resolveHoldingPhase(devices);
  if (phase !== undefined) {
    const gauge = phaseGauge(input, phase, 'import');
    return calm(heading, formatPhaseReason(phase, gauge), gauge);
  }
  const forBudget = devices.held.every(({ status }) => status.holdCause === 'daily_budget');
  return calm(heading, forBudget ? TODAYS_BUDGET_REASON : bindingLimitReason(input.meta), powerGauge(input.meta));
};

const resolveBatteries: Resolver = (input, { batteries }) => {
  const [first] = batteries;
  if (first === undefined) return null;
  const only = batteries.length === 1;
  const subject = only ? first.name : `${batteries.length} batteries`;
  const present = only ? 'is supplying' : 'are supplying';
  const kw = batteries.reduce((sum, battery) => sum + battery.kw, 0).toFixed(1);
  return calm(
    `${subject} ${input.dryRun ? 'would supply' : present} ${kw} kW`,
    bindingLimitReason(input.meta),
    powerGauge(input.meta),
  );
};

const resolveReturning: Resolver = (input, { returning }) => {
  if (returning.length === 0) return null;
  return calm(
    `${input.dryRun ? 'Would bring' : 'Bringing'} ${formatDeviceCount(returning.length)} back`,
    returning.length > 1 ? 'One at a time' : null,
    powerGauge(input.meta),
  );
};

/** Most pressing first. An alarm from any of them leads over a calm answer above it. */
const RESOLVERS: readonly Resolver[] = [
  resolvePhaseWithoutRelief, resolveGridImport, resolvePeakTarget,
  resolvePhaseExport, resolveHolding, resolveBatteries, resolveReturning,
];

/** `null` while no limit presses: the surface then says its own quiet line. */
export const resolvePressingSituation: Resolver = (input, devices) => {
  const situations = RESOLVERS.flatMap((resolve) => resolve(input, devices) ?? []);
  return situations.find(({ needsOwner }) => needsOwner) ?? situations[0] ?? null;
};
