import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { MIN_ACTIVE_MEASURED_POWER_KW } from '../observer/observedPower';
import { resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import {
  getSteppedLoadLowestActiveStep, isSteppedLoadStepOff, sortSteppedLoadSteps,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import type { SteppedLoadProfile } from '../../packages/contracts/src/types';
import { isDrawBelowOffer, readEvOfferDraw } from '../device/evOfferResponseWatch';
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

type SessionProfile = { profile: SteppedLoadProfile } & Pick<ResolvedPlanInputFacts, 'stepUpSparePowerOnly'>;

/**
 * The ladder PELS plans a charger on while its car draws less than the current
 * step allows (a cold battery, a car near full, a car-side limit): every step
 * up to the reported one. A higher step offers current the car does not take,
 * and pricing that step would shed other loads for nothing. The judge is the
 * charger's own per-phase current, not its power: a single-phase car at its
 * full current draws a third of a three-phase step's watts. The full ladder
 * returns once the car draws its step.
 *
 * Many cars always take a little less than they are offered, or a share of it.
 * So one adjacent offer stays open, at the minimum and for as long as the draw
 * follows the offer (`evOfferResponseWatch.ts`). It takes spare capacity only,
 * or solar surplus at the charger's rank on Charge on solar surplus.
 */
const resolveSelfLimitedProfile = (
  source: PlanInputProjectionSource,
  device: ToPlanDeviceInput,
  profile: SteppedLoadProfile,
): SessionProfile => {
  const offer = readEvOfferDraw({ ...device, steppedLoadProfile: profile });
  const reported = profile.steps.find((step) => step.id === device.reportedStepId);
  if (!offer || !reported || !isDrawBelowOffer(offer)) return { profile };
  const mayTakeMore = reported.id === getSteppedLoadLowestActiveStep(profile)?.id
    || source.doesCarFollowOffer(device.id, offer);
  if (mayTakeMore && hasObservedMeasuredPower(device) && device.measuredPowerKw >= MIN_ACTIVE_MEASURED_POWER_KW) {
    const trial = sortSteppedLoadSteps(profile.steps).find((step) => step.planningPowerW > reported.planningPowerW);
    if (trial) return { profile: endLadderAtPower(profile, trial.planningPowerW), stepUpSparePowerOnly: true };
  }
  return { profile: endLadderAtPower(profile, reported.planningPowerW) };
};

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

/** The ladder for the car's session as it is now: what it draws, or the minimum once it has finished. */
export const resolveSessionProfile = (
  source: PlanInputProjectionSource, device: ToPlanDeviceInput, profile: SteppedLoadProfile,
): SessionProfile => {
  if (device.chargingInstallationLoad) return { profile };
  const offered = resolveFinishedSessionProfile(device, profile);
  const answered = resolveUnansweredOfferProfile(source, device, offered);
  return answered === offered ? resolveSelfLimitedProfile(source, device, offered) : { profile: answered };
};
