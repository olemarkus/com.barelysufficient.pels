import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { capacityPeriodNoun } from './capacityPeriodCopy.ts';
import { gridImportCeilingName } from './gridImportCeilingCopy.ts';
import { buildHeroDetails, type HeroDetail } from './overviewHeroDetails.ts';
import { formatDeviceCount, groupHeroDevices, type HeroDevices } from './overviewHeroDevices.ts';
import {
  ceilingGauge, findOverloadedPhase, isGaugeOver, phaseGauge, powerGauge, projectedEnergyGauge, resolveHeroPeriod,
  usedEnergyGauge, type HeroGauge, type HeroPeriod, type HeroSituation, type PhaseName,
} from './overviewHeroGauge.ts';
import type { MainHomeJobs, OverviewHeroInput } from './overviewHeroInput.ts';
import { MAIN_FUSE_OFFER } from './setupPathModel.ts';

// The Overview hero's one answer, for every limit alike: on track, PELS is
// handling it, or the owner is needed. Only the last is alarming
// (`notes/overview-hero-spec.md`).

export type OverviewHero = HeroSituation & {
  period: HeroPeriod | null;
  details: HeroDetail[];
};

type Resolver = (input: OverviewHeroInput, devices: HeroDevices) => HeroSituation | null;

const calm = (heading: string, support: string | null, gauge: HeroGauge): HeroSituation => (
  { needsOwner: false, heading, support, gauge }
);
const alarm = (heading: string, support: string, gauge: HeroGauge): HeroSituation => (
  { needsOwner: true, heading, support, gauge }
);

const SIMULATION_CHANGES_NOTHING = 'Simulation is on, so PELS changes nothing.';

/** What the owner can do once PELS has nothing left to turn down. */
const formatOwnerAction = ({ controlOff }: HeroDevices): string => {
  const [only] = controlOff;
  if (only === undefined) return 'Turn off other appliances.';
  const target = controlOff.length === 1 ? formatDisplayDeviceName(only.name) : formatDeviceCount(controlOff.length);
  return `Turn off other appliances, or turn Power-limit control back on for ${target}.`;
};

const holdingHeading = ({ context }: OverviewHeroInput, { held }: HeroDevices): string => {
  if (held.length > 0) return `${context.dryRun ? 'Would hold' : 'Holding'} back ${formatDeviceCount(held.length)}`;
  return context.dryRun ? 'Would ease devices off' : 'Easing devices off';
};

/** Why PELS acts on a phase: to keep it under the fuse, or to get it back there. */
const formatPhaseReason = (phase: PhaseName, gauge: HeroGauge): string => (
  gauge.kind === 'phase' && isGaugeOver(gauge)
    ? `To get ${phase} back under your main fuse` : `To keep ${phase} under your main fuse`
);

const TODAYS_BUDGET_REASON = 'To stay within today’s budget';
const PEAK_TARGET_REASON = 'To stay under your peak demand target';

/** Why PELS holds devices or runs a battery: the limit that binds this cycle. */
const bindingLimitReason = ({ softLimitSource, gridImportCeiling }: OverviewHeroInput['meta']): string | null => {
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
  const { dryRun } = input.context;
  const phase = (dryRun ? findOverloadedPhase(input) : undefined) ?? input.meta.unrelievedPhase;
  if (phase === undefined) return null;
  const gauge = phaseGauge(input, phase, 'import');
  const action = `Turn off appliances on ${phase}.`;
  return gauge.kind === 'phase' && isGaugeOver(gauge)
    ? alarm(`${phase} is over your main fuse`, dryRun ? SIMULATION_CHANGES_NOTHING : action, gauge)
    : calm(`${phase} is close to your main fuse`, action, gauge);
};

const resolveGridImport: Resolver = (input, devices) => {
  const { meta, context: { dryRun } } = input;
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
  const { meta, context: { dryRun } } = input;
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
  const { meta: { exportPhase: phase, easingExport }, context: { dryRun } } = input;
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
const resolveHoldingPhase = ({ held }: HeroDevices): PhaseName | undefined => {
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
    `${subject} ${input.context.dryRun ? 'would supply' : present} ${kw} kW`,
    bindingLimitReason(input.meta),
    powerGauge(input.meta),
  );
};

const resolveReturning: Resolver = (input, { returning }) => {
  if (returning.length === 0) return null;
  return calm(
    `${input.context.dryRun ? 'Would bring' : 'Bringing'} ${formatDeviceCount(returning.length)} back`,
    returning.length > 1 ? 'One at a time' : null,
    powerGauge(input.meta),
  );
};

const formatCountedJobs = ({ priceFollowingCount: prices, smartTaskDeviceCount: tasks }: Extract<
  MainHomeJobs, { state: 'counted' }
>): string | null => {
  const jobs = [
    ...(prices > 0 ? [`${formatDeviceCount(prices)} ${prices === 1 ? 'follows' : 'follow'} prices`] : []),
    ...(tasks > 0 ? [`${formatDeviceCount(tasks)} ${tasks === 1 ? 'has a smart task' : 'have smart tasks'}`] : []),
  ];
  return jobs.length === 0 ? null : `${jobs.join(', and ')}.`;
};

const formatDutchNextStep = ({ context: { dutchSetupNextStep } }: OverviewHeroInput): string | null => {
  switch (dutchSetupNextStep) {
    case 'setup': return 'Continue with Set up PELS.';
    case 'goals': return 'Choose what PELS does with your devices.';
    // Setup's own offer, so the Overview and Limits name the fuse the same way.
    case 'fuse': return MAIN_FUSE_OFFER;
    default: return null;
  }
};

const formatDutchCharging = ({ context, devices }: OverviewHeroInput): string | null => {
  if (context.dutchSetupNextStep === undefined || context.dryRun) return null;
  const charging = devices.filter(({ homeBattery }) => (
    homeBattery?.activity === 'charging' && homeBattery.power.kind === 'observed'
  )).length;
  if (charging === 0) return null;
  return charging === 1 ? '1 home battery is charging.' : `${charging} home batteries are charging.`;
};

const formatSolarWait = ({ context }: OverviewHeroInput, { waitingForSolar }: HeroDevices): string | null => {
  const count = waitingForSolar.length;
  if (count === 0) return null;
  const present = count === 1 ? 'is waiting' : 'are waiting';
  return `${formatDeviceCount(count)} ${context.dryRun ? 'would wait' : present} for solar surplus.`;
};

/** With no limit to hold, what PELS does for the home, else the next setup step. */
const formatJobs = (input: OverviewHeroInput, devices: HeroDevices): string | null => {
  const { jobs } = input.context;
  if (jobs.state === 'setup') return `${jobs.name} · ${jobs.description}`;
  return formatSolarWait(input, devices)
    ?? formatDutchCharging(input)
    ?? (jobs.state === 'counted' ? formatCountedJobs(jobs) ?? formatDutchNextStep(input) : null);
};

// "On track" is a verdict on the period, so it needs the period's projection; in
// Simulation mode, the one that follows live control. Without it the hero speaks
// for the limits only: a smart task or a solar wait may still hold a device.
const quietHeading = ({ meta, context }: OverviewHeroInput): string => {
  const judged = meta.capacityPeriodProjection.kind === 'projected'
    && (!context.dryRun || meta.withControlOn !== undefined);
  if (judged) return `On track this ${capacityPeriodNoun(meta.capacityPeriodMinutes)}`;
  return context.dryRun ? 'No limit would hold devices back' : 'No limit is holding devices back';
};

const resolveQuiet = (input: OverviewHeroInput, devices: HeroDevices): HeroSituation => {
  const { meta } = input;
  const gauge = powerGauge(meta);
  const noLimit = meta.softLimitKw === null;
  // A Dutch home without a limit is told its next setup step before anything is managed.
  if (input.devices.length === 0 && !(noLimit && input.context.dutchSetupNextStep !== undefined)) {
    return calm('PELS is not managing any devices', null, gauge);
  }
  if (noLimit) return calm('No limit is on', formatJobs(input, devices), gauge);
  if (resolveHeroPeriod(meta)?.overBudget) return calm('Heading over this hour’s budget', null, gauge);
  const ceiling = meta.gridImportCeiling;
  const isOnlyLimit = ceiling.kind === 'on' && meta.capacitySoftLimitKw === null && meta.budgetPaceKw === null;
  return calm(isOnlyLimit ? `Within your ${gridImportCeilingName(ceiling)}` : quietHeading(input), null, gauge);
};

/** Most pressing first. An alarm from any of them leads over a calm answer above it. */
const RESOLVERS: readonly Resolver[] = [
  resolvePhaseWithoutRelief, resolveGridImport, resolvePeakTarget,
  resolvePhaseExport, resolveHolding, resolveBatteries, resolveReturning,
];

const resolveSituation = (input: OverviewHeroInput, devices: HeroDevices): HeroSituation => {
  const situations = RESOLVERS.flatMap((resolve) => resolve(input, devices) ?? []);
  return situations.find((situation) => situation.needsOwner) ?? situations[0] ?? resolveQuiet(input, devices);
};

export const resolveOverviewHero = (input: OverviewHeroInput): OverviewHero => {
  const devices = groupHeroDevices(input.devices, input.context.dryRun);
  const situation = resolveSituation(input, devices);
  const { support, gauge } = situation;
  const showsPeriod = gauge.kind === 'period_used' || gauge.kind === 'period_projected';
  return {
    ...situation,
    // The cheapest hour fills the line only when nothing more pressing does.
    support: support ?? (input.cheapestHour === null ? null : `Cheapest ahead: ${input.cheapestHour}`),
    period: showsPeriod ? null : resolveHeroPeriod(input.meta),
    details: buildHeroDetails(input, devices, situation),
  };
};
