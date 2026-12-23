import {
  hasStandingCommandGrant, resolveDeviceControlPosture, resolveStartPolicyInForce,
} from '../device/temperatureControlPosture';
import { resolveDeviceStartPolicy, type DeviceStartPolicy }
  from '../../packages/shared-domain/src/settings/deviceStartPolicy';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { resolveObservedCurrentState } from '../observer/observedState';
import { MIN_ACTIVE_MEASURED_POWER_KW } from '../observer/observedPower';
import { resolveCommandableNow } from '../../packages/shared-domain/src/commandableNow';
import { resolveCanSetControl } from '../device/deviceActionProjection';
import type { BoostResolveInput } from '../device/deviceActionProjection';
import { isEvDevice, resolveEvChargeAction } from '../../packages/shared-domain/src/evPlugState';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import { hasObservedStateOfCharge } from '../../packages/shared-domain/src/stateOfChargeObservedState';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import {
  buildResidualKwForPlanDevice,
} from './residualKwForPlanDevice';
import type {
  PlanInputProjectionSource,
  ResolvedPlanInputFacts,
  ToPlanDeviceInput,
  ToPlanDeviceOptions,
} from './planInputDeviceTypes';
import {
  buildStepPowerCalibrationView,
  resolveConfirmedNotDrawing,
} from './calibrationViews';
import {
  resolveEffectiveShedBehavior,
  resolveEffectiveTemperatureBoost,
  resolvePlanBoostFields,
  resolvePlanCommandability,
  resolvePlanCommandabilityReason,
  resolvePlanObjective,
  resolveSteppedClusterFields,
  resolveSteppedLadderMissing,
  resolveSurplusPostureForDevice,
} from './planInputDeviceHelpers';
import { resolveEvTargetPowerPlannerProfile } from '../device/targetPowerReachability';
import { resolveStorageCluster } from './storageProjection';
import { resolveChargingDrawPhases, resolvePhaseFootprint } from '../phaseFootprint/resolvePhaseFootprint';
import { resolveOperatingChargingPhases } from '../phaseFootprint/chargingPhaseFootprints';
import { projectChargeTargetHold } from './chargeTargetHold';
import {
  getSteppedLoadLowestActiveStep, hasUsableSteppedLoadLadder, isSteppedLoadStepOff, sortSteppedLoadSteps,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import type { SteppedLoadProfile } from '../../packages/contracts/src/types';
import type { SteppedClusterFields } from '../plan/planTypes';

/**
 * The owner's standing grants for a device, read from the same settings the
 * facts below resolve its posture from. Needs no device facts, so it answers
 * for a device the plan input does not carry yet (one with no power reading).
 */
export const resolveStandingCommandGrant = (
  source: PlanInputProjectionSource,
  deviceId: string,
): boolean => hasStandingCommandGrant(
  source.resolveManagedState(deviceId),
  source.isCapacityControlEnabled(deviceId),
  resolveDeviceStartPolicy(source.deviceControl.deviceStartPolicies, deviceId),
);

/** The contract's present-only-when-set postures: the key is the whole of "set". */
const resolvePresenceFlags = (
  steppedLadderMissing: boolean,
  surplusOnly: boolean,
  externalOffHoldActive: boolean,
): Pick<ResolvedPlanInputFacts, 'steppedLadderMissing' | 'surplusOnly' | 'externalOffHoldActive'> => ({
  ...(steppedLadderMissing ? { steppedLadderMissing: true as const } : {}),
  ...(surplusOnly ? { surplusOnly: true as const } : {}),
  ...(externalOffHoldActive ? { externalOffHoldActive: true as const } : {}),
});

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

/** A car drawing under this share of its step's current is limiting itself. */
const SELF_LIMITED_DRAW_RATIO = 0.85;

/**
 * The ladder PELS plans a charger on while its car draws less than the current
 * step allows (a cold battery, a car near full, a car-side limit): every step
 * up to the reported one. A higher step offers current the car does not take,
 * and pricing that step would shed other loads for nothing. The judge is the
 * charger's own per-phase current, not its power: a single-phase car at its
 * full current draws a third of a three-phase step's watts. The full ladder
 * returns once the car draws its step. At the minimum, one adjacent offer
 * lets a car that still takes power show whether it can draw more.
 */
const resolveSelfLimitedProfile = (
  device: ToPlanDeviceInput,
  profile: SteppedLoadProfile,
): SessionProfile => {
  if (!isEvObserved(device) || resolveEvChargeAction(device.evChargingState) !== 'keep') return { profile };
  const currents = device.chargerPhaseCurrentsA;
  const reported = profile.steps.find((step) => step.id === device.reportedStepId);
  const stepA = reported?.planningCurrentA;
  if (!currents || !reported || stepA === undefined || stepA <= 0) return { profile };
  if (Math.max(...currents) >= stepA * SELF_LIMITED_DRAW_RATIO) return { profile };
  if (reported.id === getSteppedLoadLowestActiveStep(profile)?.id
    && hasObservedMeasuredPower(device) && device.measuredPowerKw >= MIN_ACTIVE_MEASURED_POWER_KW) {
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

/**
 * Whether a managed device's watt target is Homey's to claim. The plan claims
 * it in the cycles PELS may command the device (`buildExecutableDeviceIntent`).
 */
const resolveTargetPowerClaim = (
  source: PlanInputProjectionSource, device: ToPlanDeviceInput, managed: boolean,
): Pick<ResolvedPlanInputFacts, 'targetPowerClaimNeeded'> => (
  managed && device.available !== false && source.getTargetPowerControlClaim(device.id) === 'needed'
    ? { targetPowerClaimNeeded: true as const } : {}
);

/** What a charger has been seen to draw, while its command ladder offers a step above that. */
const resolveHighestReachedPower = (
  confirmed: SteppedLoadProfile, offered: SteppedLoadProfile | undefined,
): Pick<ResolvedPlanInputFacts, 'highestReachedPowerKw'> => {
  const reachedW = Math.max(0, ...confirmed.steps.map((step) => step.planningPowerW));
  return offered?.steps.some((step) => step.planningPowerW > reachedW)
    ? { highestReachedPowerKw: reachedW / 1000 } : {};
};

/** The ladder for the car's session as it is now: what it draws, or the minimum once it has finished. */
const resolveSessionProfile = (
  source: PlanInputProjectionSource, device: ToPlanDeviceInput, profile: SteppedLoadProfile,
): SessionProfile => {
  if (device.chargingInstallationLoad) return { profile };
  const offered = resolveFinishedSessionProfile(device, profile);
  const answered = resolveUnansweredOfferProfile(source, device, offered);
  return answered === offered ? resolveSelfLimitedProfile(device, offered) : { profile: answered };
};

/** Resolve the command ladder and an incompatible car range together at the input boundary. */
const resolveSteppedPlanInputFields = (
  source: PlanInputProjectionSource,
  device: ToPlanDeviceInput,
): SteppedClusterFields & Pick<
  ResolvedPlanInputFacts,
  'carCurrentRangeUnavailable' | 'highestReachedPowerKw' | 'bookingLoadProfile' | 'stepUpSparePowerOnly'
> => {
  const isSteppedDevice = isSteppedLoadSnapshot(device);
  const limitedSteppedLoadProfile = isSteppedDevice
    ? resolveEvTargetPowerPlannerProfile({
      config: device.targetPowerConfig?.preset
        ? { ...source.deviceControl.getDeviceTargetPowerConfig(device.id), ...device.targetPowerConfig }
        : device.targetPowerConfig,
      confirmedProfile: device.steppedLoadProfile,
      nowMs: source.getNow().getTime(),
    })
    : undefined;
  const carCurrentRangeUnavailable = device.carCurrentRangeUnavailable === true
    || (device.targetPowerConfig?.currentLimits !== undefined
      && !hasUsableSteppedLoadLadder(limitedSteppedLoadProfile));
  if (carCurrentRangeUnavailable) {
    // Keep the usable device ladder so the forced-off policy can pause charging.
    return {
      ...resolveSteppedClusterFields(isSteppedDevice ? device.steppedLoadProfile : undefined, device),
      carCurrentRangeUnavailable: true,
    };
  }
  if (!isSteppedDevice || !limitedSteppedLoadProfile) return {};
  const { profile, ...trial } = resolveSessionProfile(source, device, limitedSteppedLoadProfile);
  return {
    ...resolveSteppedClusterFields(profile, device),
    ...resolveHighestReachedPower(device.steppedLoadProfile, profile),
    ...(profile !== limitedSteppedLoadProfile ? { bookingLoadProfile: limitedSteppedLoadProfile } : {}),
    ...trial,
  };
};

/** Resolve configuration and observation into the facts used by plan input. */
function resolveLastResortSetup(source: PlanInputProjectionSource, device: ToPlanDeviceInput) {
  const maximumW = source.deviceControl.lastResortDevices?.[device.id];
  // The grant is for the switch. A setpoint on the same device follows the
  // temperature logic, which needs no command authority, so it does not exclude it.
  if (maximumW === undefined || device.isBatteryOrSolar
    || isEvDevice(device) || isSteppedLoadSnapshot(device)) return undefined;
  const observation = device.binaryControlObservation;
  return {
    maximumW,
    ...(hasObservedMeasuredPower(device) ? { metered: true as const } : {}),
    ...(observation?.observedValue === false ? { observedOffAtMs: observation.observedAtMs } : {}),
  };
}

// A reading that appears while the relay is off cannot strand PELS's own OFF:
// the restore still reserves the full maximum. A running relay with a reading
// is no longer an unmetered relay, so PELS leaves it alone.
function resolveLastResortControl(managed: boolean, source: PlanInputProjectionSource, device: ToPlanDeviceInput) {
  const observation = device.binaryControlObservation;
  return {
    managed,
    commandAuthority: managed && device.canSetControl === true && observation !== undefined
      && device.binaryControl?.on === observation.observedValue
      && (observation.observedValue === false || !hasObservedMeasuredPower(device))
      && !source.deviceControl.devicePowerSources?.[device.id],
  };
}

function resolvePlanControlPolicy(
  source: PlanInputProjectionSource, device: ToPlanDeviceInput, capacityControlEnabled: boolean,
  lastResort: boolean, startPolicy: DeviceStartPolicy,
) {
  const managed = source.resolveManagedState(device.id);
  return lastResort ? {
    control: resolveLastResortControl(managed, source, device),
    startPolicyInForce: 'unrestricted' as const,
    budgetExempt: false,
  } : {
    control: resolveDeviceControlPosture(device, managed, capacityControlEnabled, startPolicy),
    startPolicyInForce: resolveStartPolicyInForce(startPolicy, capacityControlEnabled),
    budgetExempt: source.deviceControl.isBudgetExempt(device.id),
  };
}

function canCommandPhysicalDevice(device: ToPlanDeviceInput): boolean {
  const installationCarFinished = device.controlAdapter?.chargingInstallation !== undefined
    && isEvObserved(device) && resolveEvChargeAction(device.evChargingState) === 'offer';
  return !installationCarFinished && resolveCommandableNow(device);
}

const readChargerCurrentHandoff = (source: PlanInputProjectionSource, device: ToPlanDeviceInput) => (
  device.isEvCharger ? source.readChargerCurrentHandoff(device.id) : undefined
);

const resolveSessionHigh = (
  source: PlanInputProjectionSource,
  device: ToPlanDeviceInput,
): Pick<ResolvedPlanInputFacts, 'stateOfChargeSessionHighPercent'> => {
  const percent = device.isEvCharger ? source.readStateOfChargeSessionHigh(device.id) : undefined;
  return percent === undefined ? {} : { stateOfChargeSessionHighPercent: percent };
};

export const resolvePlanInputDeviceFacts = (
  source: PlanInputProjectionSource,
  device: ToPlanDeviceInput,
  options: ToPlanDeviceOptions,
): ResolvedPlanInputFacts => {
  const isSteppedDevice = isSteppedLoadSnapshot(device);
  const steppedCluster = resolveSteppedPlanInputFields(source, device);
  const observedCurrentState = resolveObservedCurrentState(device);
  const powerCalibration = source.getPowerCalibrationSnapshot();
  const calibration = isSteppedDevice || device.isEvCharger
    ? buildStepPowerCalibrationView(powerCalibration, device)
    : undefined;
  const confirmedNotDrawing = typeof device.reportedStepId === 'string'
    ? resolveConfirmedNotDrawing(
      powerCalibration,
      source.getNow().getTime(),
      device,
      observedCurrentState === 'off',
    )
    : false;

  const physicallyCommandable = canCommandPhysicalDevice(device);
  const externalOffHoldActive = source.isExternalOffHoldActive(device.id, device);
  const commandability = resolvePlanCommandability(
    source, device, options, physicallyCommandable, externalOffHoldActive,
  );
  const commandabilityReason = commandability.reason !== 'none'
    ? commandability.reason
    : resolvePlanCommandabilityReason(device);
  const objective = resolvePlanObjective(device);
  const canSetControlResolved = resolveCanSetControl({
    binaryControl: device.binaryControl,
    capabilities: device.capabilities,
    canSetControl: device.canSetControl,
  });
  const shedBehavior = resolveEffectiveShedBehavior(source, device);
  const temperatureBoost = resolveEffectiveTemperatureBoost(source, device);
  const evBoost = source.deviceControl.getEvBoostConfig(device.id);
  const startPolicy = resolveDeviceStartPolicy(source.deviceControl.deviceStartPolicies, device.id);
  const capacityControlEnabled = source.isCapacityControlEnabled(device.id);
  const lastResort = resolveLastResortSetup(source, device);
  const { control, startPolicyInForce, budgetExempt } = resolvePlanControlPolicy(
    source, device, capacityControlEnabled, lastResort !== undefined, startPolicy,
  );
  const learnedPhases = source.getLearnedPhaseFootprint(device.id);
  const hasStandingDemand = !isEvDevice(device);
  const { surplusOnly, surplusTracking } = lastResort ? { surplusOnly: false, surplusTracking: false }
    : resolveSurplusPostureForDevice(
    source,
    device,
    options,
    control,
    hasStandingDemand,
  );
  const boostInput: BoostResolveInput = {
    commandableNow: physicallyCommandable,
    targets: device.targets,
    steppedLoadProfile: steppedCluster.steppedLoadProfile,
    ...(hasObservedStateOfCharge(device) ? { stateOfCharge: device.stateOfCharge } : {}),
    ...(device.temperature
      ? { currentTemperature: device.temperature.currentTemperature }
      : {}),
    ...(evBoost ? { evBoost } : {}),
    ...(temperatureBoost ? { temperatureBoost } : {}),
  };
  const residualKw = buildResidualKwForPlanDevice({
    device,
    hasBinaryControl: device.binaryControl !== undefined,
    shedBehavior,
  });

  return {
    ...steppedCluster,
    ...resolvePresenceFlags(resolveSteppedLadderMissing(device, steppedCluster), surplusOnly, externalOffHoldActive),
    currentState: observedCurrentState,
    ...(lastResort ? { lastResort } : {}),
    ...(calibration ? { stepPowerCalibration: calibration } : {}),
    confirmedNotDrawing,
    commandableNow: commandability.commandableNow,
    ...(commandabilityReason ? { commandabilityReason } : {}),
    ...objective,
    waitingForCarAssociation: source.isWaitingForCarAssociation(device.id),
    ...resolveSessionHigh(source, device),
    ...resolveTargetPowerClaim(source, device, control.managed),
    chargerCurrentHandoff: readChargerCurrentHandoff(source, device),
    ...resolvePlanBoostFields(boostInput),
    canSetControlResolved,
    startPolicy,
    control,
    startPolicyInForce,
    chargeTargetHold: projectChargeTargetHold(source, device, control),
    surplusTracking,
    hasStandingDemand,
    residualKw,
    budgetExempt,
    phaseFootprint: resolvePhaseFootprint({
      ownerConnection: source.deviceControl.getDevicePhaseConnection(device.id),
      isEvCharger: device.isEvCharger,
      chargerPhaseCurrentsA: device.chargerPhaseCurrentsA,
      evPreset: device.targetPowerConfig?.preset,
      learned: learnedPhases,
      operatingPhases: device.isEvCharger ? resolveOperatingChargingPhases(device.steppedLoadProfile) : undefined,
    }),
    chargingDrawPhases: resolveChargingDrawPhases({
      isEvCharger: device.isEvCharger,
      chargerPhaseCurrentsA: device.chargerPhaseCurrentsA,
      sessionDrawPhases: device.chargerSessionDrawPhases,
      learned: learnedPhases,
    }),
    ...resolveStorageCluster(source, device, options),
  };
};
