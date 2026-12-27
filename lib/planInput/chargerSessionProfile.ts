import { resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import {
  getSteppedLoadLowestActiveStep, isSteppedLoadStepOff,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import type { SteppedLoadProfile } from '../../packages/contracts/src/types';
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

/**
 * Whether the ladder ends at the level above the car's saved limit while its
 * retry is open (`EvCarOfferLimits.readCarOfferRetryA`): a trial, which takes
 * spare capacity only, or solar surplus at the charger's rank on Charge on
 * solar surplus.
 */
const endsAtCarOfferRetry = (
  source: PlanInputProjectionSource, device: ToPlanDeviceInput, profile: SteppedLoadProfile,
): boolean => {
  const retryA = source.readCarOfferRetryA(device.id);
  const top = profile.steps.filter((step) => !isSteppedLoadStepOff(step))
    .reduce<SteppedLoadProfile['steps'][number] | undefined>(
      (highest, step) => (highest && highest.planningPowerW >= step.planningPowerW ? highest : step), undefined);
  return retryA !== undefined && top?.planningCurrentA === retryA;
};

/**
 * The ladder for the car's session as it is now: the minimum once it has
 * finished, up to the running step while it takes nothing. A car that takes
 * less than its offer is held by its charger's current range, which carries
 * the limit it keeps (`lib/device/evCarOfferLimits.ts`); the level above that
 * limit, while it is tried, is a trial.
 */
export const resolveSessionProfile = (
  source: PlanInputProjectionSource, device: ToPlanDeviceInput, profile: SteppedLoadProfile,
): SessionProfile => {
  if (device.chargingInstallationLoad) return { profile };
  const offered = resolveFinishedSessionProfile(device, profile);
  const answered = resolveUnansweredOfferProfile(source, device, offered);
  if (answered !== offered || !endsAtCarOfferRetry(source, device, answered)) return { profile: answered };
  return { profile: answered, stepUpSparePowerOnly: true };
};
