import { resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import {
  getSteppedLoadLowestActiveStep, isSteppedLoadStepOff,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import { resolveObservedCurrentState } from '../observer/observedState';
import type { SteppedLoadProfile } from '../../packages/contracts/src/types';
import type { ChargingInstallationLoad } from '../../packages/planner-types/src/planInputDevice';
import { isDrawBelowOffer, readEvOfferDraw } from '../device/evOfferReading';
import type { PlanInputProjectionSource, ResolvedPlanInputFacts, ToPlanDeviceInput } from './planInputDeviceTypes';

/**
 * The ladder PELS plans a charger on while its car has finished the session
 * (`offer`, `resolveEvChargeAction`): its off step and its lowest charging
 * step. PELS keeps that current on offer for when the car asks again, and never
 * raises it. A higher step offers a car that takes nothing more current, and
 * queues ahead of a charger whose car is charging; the switch-on write sends
 * the same minimum (`lib/device/easee/switch.ts`). The full ladder returns with
 * the next session state.
 */
const resolveFinishedSessionProfile = (
  device: ToPlanDeviceInput,
  profile: SteppedLoadProfile,
): SteppedLoadProfile => {
  if (!isEvObserved(device) || resolveEvChargeAction(device.evChargingState) !== 'offer') return profile;
  const lowest = getSteppedLoadLowestActiveStep(profile);
  if (lowest === null) return profile;
  return { ...profile, steps: profile.steps.filter((step) => isSteppedLoadStepOff(step) || step.id === lowest.id) };
};

const endLadderAtReportedStep = (device: ToPlanDeviceInput, profile: SteppedLoadProfile): SteppedLoadProfile => {
  const reported = profile.steps.find((step) => step.id === device.reportedStepId);
  if (!reported || isSteppedLoadStepOff(reported)) return profile;
  return endLadderAtPower(profile, reported.planningPowerW);
};

const endLadderAtPower = (profile: SteppedLoadProfile, watts: number): SteppedLoadProfile => (
  { ...profile, steps: profile.steps.filter((step) => step.planningPowerW <= watts) }
);

/**
 * The ladder PELS plans a charger on while its car leaves the running offer
 * unanswered: every step up to the reported one. The fact settles only after
 * the car had its time to start (`evNoDrawWatch.ts`), so a start is planned on
 * the full ladder, which also returns once the car draws power.
 */
const resolveUnansweredOfferProfile = (
  source: PlanInputProjectionSource,
  device: ToPlanDeviceInput,
  profile: SteppedLoadProfile,
): SteppedLoadProfile => (
  source.isCarNotTakingPower(device.id) ? endLadderAtReportedStep(device, profile) : profile
);

type SessionProfile = { profile: SteppedLoadProfile } & Pick<ResolvedPlanInputFacts, 'stepUpSparePowerOnly'>;

/** The watts up to which a step-up is ordinary: the highest step at `aboveA`, else the ladder's lowest. */
const resolveOrdinaryTopW = (profile: SteppedLoadProfile, aboveA: number): number => Math.max(
  getSteppedLoadLowestActiveStep(profile)?.planningPowerW ?? 0,
  ...profile.steps.filter((step) => step.planningCurrentA !== undefined && step.planningCurrentA <= aboveA)
    .map((step) => step.planningPowerW),
);

/**
 * The ladder PELS plans a charger on while its car draws less than the current
 * step allows (a cold battery, a car near full, a car-side limit): every step
 * up to the reported one, from the charger's latest reading. A higher step
 * offers current the car does not take, and pricing it would shed other loads
 * for nothing. The judge is the charger's own per-phase current, not its
 * power: a single-phase car at its full current draws a third of a three-phase
 * step's watts. The full ladder returns once the car draws its step, or once
 * it has followed a change of its offer: it takes a share of any offer
 * (`EvCarOfferLimits.followsOffer`).
 *
 * The only way up for a car under its offer is a trial: the level above its
 * hold at the lowest level or above its saved limit, when one is due
 * (`EvCarOfferLimits.readCarOfferTrial`). Every step-up above where trials
 * begin takes spare capacity only, or solar surplus at the charger's rank on
 * Charge on solar surplus. Under that level, and while the charger is off, the
 * ladder ends there and its steps are ordinary.
 */
const resolveSelfLimitedProfile = (
  source: PlanInputProjectionSource,
  device: ToPlanDeviceInput,
  profile: SteppedLoadProfile,
): SessionProfile => {
  const trial = source.readCarOfferTrial(device.id);
  const offer = readEvOfferDraw({ ...device, steppedLoadProfile: profile });
  // The charger's own ladder: its current may lie outside the range its car is planned on.
  const reported = device.controlModel === 'stepped_load'
    ? device.steppedLoadProfile.steps.find((step) => step.id === device.reportedStepId) : undefined;
  const ordinaryTopW = trial && resolveOrdinaryTopW(profile, trial.aboveA);
  const belowTrials = ordinaryTopW !== undefined && (resolveObservedCurrentState(device) === 'off'
    || (reported !== undefined && reported.planningPowerW < ordinaryTopW));
  if (offer && reported && isDrawBelowOffer(offer) && !source.doesCarFollowOffer(device.id)) {
    // The trial level, also while the charger already runs it.
    const tried = belowTrials ? undefined : profile.steps.find((step) => (
      step.planningCurrentA === trial?.levelA && step.planningPowerW >= reported.planningPowerW));
    return tried
      ? { profile: endLadderAtPower(profile, tried.planningPowerW), stepUpSparePowerOnly: true }
      : { profile: endLadderAtPower(profile, reported.planningPowerW) };
  }
  if (ordinaryTopW === undefined || !profile.steps.some((step) => step.planningPowerW > ordinaryTopW)) {
    return { profile };
  }
  return belowTrials ? { profile: endLadderAtPower(profile, ordinaryTopW) } : { profile, stepUpSparePowerOnly: true };
};

/**
 * The ladder PELS plans a shared charging installation on. No car's own answer
 * caps the current the others share, but until a car takes it a higher current
 * reaches nobody: the ladder then ends at the current the installation holds,
 * or at its lowest charging step when it holds less.
 */
const resolveInstallationProfile = (
  load: ChargingInstallationLoad, profile: SteppedLoadProfile,
): SteppedLoadProfile => {
  const lowest = getSteppedLoadLowestActiveStep(profile);
  if (load.charging || load.level === undefined || lowest === null) return profile;
  return endLadderAtPower(profile, Math.max(load.level.watts, lowest.planningPowerW));
};

/**
 * The ladder for the car's session as it is now: the minimum once it has
 * finished, up to the running step while it takes nothing or less than its
 * step. Its charger's current range carries the limit the car keeps
 * (`lib/device/evCarOfferLimits.ts`).
 */
export const resolveSessionProfile = (
  source: PlanInputProjectionSource, device: ToPlanDeviceInput, profile: SteppedLoadProfile,
): SessionProfile => {
  if (device.chargingInstallationLoad) {
    return { profile: resolveInstallationProfile(device.chargingInstallationLoad, profile) };
  }
  const offered = resolveFinishedSessionProfile(device, profile);
  const answered = resolveUnansweredOfferProfile(source, device, offered);
  return answered === offered ? resolveSelfLimitedProfile(source, device, offered) : { profile: answered };
};
