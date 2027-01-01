import { CHARGE_TARGETS_UPDATED } from './evChargeTargetFacts.ts';
import { CHARGING_SETUP_UPDATED } from './chargingSetupFacts.ts';
import { onSetupBatteryPlansChange } from './setupBatteryPlan.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { getHomeScope } from './homeScope.ts';
import { countMainHomeJobs, readMainHomeManagedDevices } from './mainHomeDevices.ts';
import { orderModePriorityDevices } from './modePriorityDisplay.ts';
import { readMainOperatingMode } from './operatingMode.ts';
import type { RecommendationGroups, SetupRecommendation } from './recommendationsModel.ts';
import type { RecommendationNavigation } from './recommendationActions.ts';
import { resolveSetupGoalChoices } from './setupGoals.ts';
import { resolveSetupGuidance, type SetupGuidance } from './setupGuidance.ts';
import { assessSetupDevice, type SetupDevice } from './setupJobs.ts';
import { state } from './state.ts';
import type { MainHomeJobs } from './overviewHeroInput.ts';
import { readSetupLimitsInForce, type SetupPathRead } from './setupPathFacts.ts';

export type OverviewSetupAction = {
  title: string;
  label: string;
  open: () => void;
  recommendation?: SetupRecommendation;
};

// Use Review's order when several managed devices need attention.
const readSetupDevices = (): SetupDevice[] => {
  const managed = readMainHomeManagedDevices();
  if (managed.state !== 'ready' || state.loadedModeHomeId !== MAIN_HOME_ID) return [];
  return orderModePriorityDevices(state.modePriorityCatalog, state.activeMode, managed.devices).map(assessSetupDevice);
};

export const readOverviewSetupGuidance = (goals = resolveSetupGoalChoices()): SetupGuidance => {
  return goals.state === 'ready'
    ? resolveSetupGuidance(readSetupDevices(), goals.hasActions) : { kind: 'unchecked' };
};

const simulatingMain = (): boolean => state.dryRun && getHomeScope().selectedHomeId === MAIN_HOME_ID
  && readMainOperatingMode()?.mode === 'metered';

// When the normal counts have nothing to say, name the saved purpose of
// the first configured device. Only the plan can say what is happening now.
export const readOverviewJobs = (now: number, setup: SetupPathRead): MainHomeJobs => {
  const jobs = countMainHomeJobs(now);
  if (jobs.state === 'uncounted' || jobs.priceFollowingCount > 0 || jobs.smartTaskDeviceCount > 0
    || setup.state !== 'complete' || !simulatingMain() || readSetupLimitsInForce() !== false) return jobs;
  const device = readSetupDevices().find(row => row.job.kind === 'configured');
  return device?.job.kind === 'configured'
    ? { state: 'setup', name: device.name, description: device.job.description } : jobs;
};

// An owner who dismissed the equivalent card has already seen the offer.
// Some prerequisites, and the battery plan, have no card of their own.
export const readOverviewSetupAction = (
  groups: RecommendationGroups, navigation: RecommendationNavigation,
): OverviewSetupAction | null => {
  if (!simulatingMain()) return null;
  const choices = resolveSetupGoalChoices();
  const guidance = readOverviewSetupGuidance(choices);
  if (guidance.kind === 'goals') {
    const goals = ({ target }: SetupRecommendation) => target.kind === 'setup-goals';
    if (groups.dismissed.some(goals)) return null;
    // The goals card also honours dismissals of its former individual offers.
    const recommendation = groups.active.find(goals);
    const battery = choices.state === 'ready' && choices.devices.some(row => row.battery?.state === 'ready');
    if (!recommendation && !battery) return null;
    return {
      title: 'No device has a job yet.', label: 'Choose what PELS does',
      open: () => navigation.openPanel('devices', 'goals'),
      recommendation,
    };
  }
  if (guidance.kind !== 'blocked') return null;
  const { action, deviceId, name } = guidance;
  const matches = ({ target }: SetupRecommendation) => target.kind === 'device'
    && target.deviceId === deviceId && target.focus === action.focus;
  if (groups.dismissed.some(matches)) return null;
  return {
    title: `${name} needs setup. ${action.hint}`, label: action.label,
    open: () => navigation.openDevice(deviceId, action.focus),
    recommendation: groups.active.find(matches),
  };
};

export const onOverviewSetupChange = (refresh: () => void): void => {
  document.addEventListener(CHARGE_TARGETS_UPDATED, refresh);
  document.addEventListener(CHARGING_SETUP_UPDATED, refresh);
  document.addEventListener('modes-loaded', refresh);
  onSetupBatteryPlansChange(refresh);
};
