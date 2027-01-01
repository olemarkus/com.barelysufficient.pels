import {
  formatDeviceCount, groupPlanDevices, type PlanDeviceGroups,
} from '../../../shared-domain/src/powerSituation/deviceGroups.ts';
import { powerGauge } from '../../../shared-domain/src/powerSituation/gauge.ts';
import {
  calm, resolvePressingSituation, type PowerSituation,
} from '../../../shared-domain/src/powerSituation/situation.ts';
import { gridImportCeilingName } from '../../../shared-domain/src/powerLimitNames.ts';
import { capacityPeriodNoun } from '../../../shared-domain/src/settings/capacityPeriod.ts';
import { buildHeroDetails, type HeroDetail } from './overviewHeroDetails.ts';
import type { MainHomeJobs, OverviewHeroInput } from './overviewHeroInput.ts';
import { resolveHeroPeriod, type HeroPeriod } from './overviewHeroPeriod.ts';
import { MAIN_FUSE_OFFER } from './setupPathModel.ts';

// The Overview hero: the shared answer for the home's limits while one presses,
// else the page's own quiet line (`notes/overview-hero-spec.md`).

export type OverviewHero = PowerSituation & {
  period: HeroPeriod | null;
  details: HeroDetail[];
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

const formatDutchCharging = ({ context, devices, dryRun }: OverviewHeroInput): string | null => {
  if (context.dutchSetupNextStep === undefined || dryRun) return null;
  const charging = devices.filter(({ homeBattery }) => (
    homeBattery?.activity === 'charging' && homeBattery.power.kind === 'observed'
  )).length;
  if (charging === 0) return null;
  return charging === 1 ? '1 home battery is charging.' : `${charging} home batteries are charging.`;
};

const formatSolarWait = ({ dryRun }: OverviewHeroInput, { waitingForSolar }: PlanDeviceGroups): string | null => {
  const count = waitingForSolar.length;
  if (count === 0) return null;
  const present = count === 1 ? 'is waiting' : 'are waiting';
  return `${formatDeviceCount(count)} ${dryRun ? 'would wait' : present} for solar surplus.`;
};

/** With no limit to hold, what PELS does for the home, else the next setup step. */
const formatJobs = (input: OverviewHeroInput, devices: PlanDeviceGroups): string | null => {
  const { jobs } = input.context;
  if (jobs.state === 'setup') return `${jobs.name} · ${jobs.description}`;
  return formatSolarWait(input, devices)
    ?? formatDutchCharging(input)
    ?? (jobs.state === 'counted' ? formatCountedJobs(jobs) ?? formatDutchNextStep(input) : null);
};

// "On track" is a verdict on the period, so it needs the period's projection; in
// Simulation mode, the one that follows live control. Without it the hero speaks
// for the limits only: a smart task or a solar wait may still hold a device.
const quietHeading = ({ meta, dryRun }: OverviewHeroInput): string => {
  const judged = meta.capacityPeriodProjection.kind === 'projected'
    && (!dryRun || meta.withControlOn !== undefined);
  if (judged) return `On track this ${capacityPeriodNoun(meta.capacityPeriodMinutes)}`;
  return dryRun ? 'No limit would hold devices back' : 'No limit is holding devices back';
};

const resolveQuiet = (input: OverviewHeroInput, devices: PlanDeviceGroups): PowerSituation => {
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

export const resolveOverviewHero = (input: OverviewHeroInput): OverviewHero => {
  const devices = groupPlanDevices(input.devices, input.dryRun);
  const situation = resolvePressingSituation(input, devices) ?? resolveQuiet(input, devices);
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
