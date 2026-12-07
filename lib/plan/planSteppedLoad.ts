import {
  getSteppedLoadHighestStep,
  getSteppedLoadLowestActiveStep,
  getSteppedLoadOffStep,
  getSteppedLoadRestoreStep,
  getSteppedLoadStep,
  getSteppedLoadLowestStep,
  isSteppedLoadOffStep,
  resolveSteppedLoadPlanningPowerKw,
  sortSteppedLoadSteps,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import {
  isSteppedDeviceAtActiveStep,
  isSteppedDeviceAtOffStep,
} from './planSteppedDeviceStep';
import {
  getSteppedLoadNextLowerStep,
  getSteppedLoadNextHigherStep,
} from '../utils/steppedLoadLadder';
import type {
  SteppedLoadProfile,
  SteppedLoadStep,
} from '../../packages/contracts/src/types';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import { isBinaryPlanDevice } from './planBinaryDevice';
import { resolveOperatingChargingPhases } from '../phaseFootprint/chargingPhaseFootprints';
import type {
  DevicePlanDevice,
  MeteredKind,
  PlanInputDevice,
  PlannedShedTargetKind,
  SteppedDiscriminantProbe,
  SteppedLoadKind,
  SteppedPlanDevice,
  SteppedPlanInputDevice,
} from './planTypes';

// The stepped discriminant is the presence of a valid `steppedLoadProfile`
// (`controlModel` is a producer-only setting on the snapshot, not a planner
// field), split across the discriminated-union variants, so it is no longer a
// common key of `PlanInputDevice | DevicePlanDevice` and cannot be `Pick`ed
// from the union. The step helpers below accept the `SteppedDiscriminantProbe`
// "might be stepped" shape (the profile as a plain optional); the
// `isSteppedLoadDevice` guard narrows it to the required shape before any
// profile read.
// `selectedStepId` arrives via the probe (it moved onto the stepped cluster,
// so it is no longer a common key of the unions and cannot be `Pick`ed).
type StepCapableDevice = SteppedDiscriminantProbe & Pick<
  PlanInputDevice | DevicePlanDevice,
  | 'reportedStepId'
  | 'desiredStepId'
>;
type StepIdentityFields = Pick<StepCapableDevice, 'reportedStepId' | 'selectedStepId' | 'desiredStepId'>;
type StepSheddingCapableDevice = SteppedDiscriminantProbe & Pick<
  PlanInputDevice,
  | 'stepCommandPending'
  | 'stepCommandStatus'
> & StepIdentityFields;

type StepTransitionCapableDevice = {
  steppedLoadProfile?: StepCapableDevice['steppedLoadProfile'];
  reportedStepId?: string;
  selectedStepId?: StepCapableDevice['selectedStepId'];
  desiredStepId?: StepCapableDevice['desiredStepId'];
  currentState?: string;
  // Producer-resolved on/off truth (present iff binary). Read directly; for a
  // stepped device this folds the step-off axis, so it equals the old
  // `currentState === 'off'` decision the helpers used.
  currentOn?: boolean;
  plannedState?: string;
  /**
   * This cycle's decided shed END STATE (`resolvePlannedShedTargetKind`), NOT
   * the configured shed behaviour. The two are not interchangeable here: a
   * `turn_off` behaviour is only the floor, so a device it covers may still be
   * decided at an intermediate rung, and entering the full-shed branch on the
   * behaviour would command a binary off the plan did not decide.
   */
  plannedShedTargetKind?: PlannedShedTargetKind;
};

export type SteppedLoadEffectiveTransition =
  | 'full_shed_to_off'
  | 'restore_from_off_at_low'
  | 'step_down_while_on'
  | 'step_up_while_on'
  | 'steady';

export type SteppedLoadPreparationPurpose = 'prepare_for_off' | 'prepare_for_on' | null;

export type SteppedLoadTransitionPhase = 'step_preparation' | 'binary_transition' | 'settled';

export type SteppedLoadTransition = {
  effectiveTransition: SteppedLoadEffectiveTransition;
  stepPreparationPurpose: SteppedLoadPreparationPurpose;
  binaryTarget: boolean | null;
  commandStepId: string | undefined;
  plannedDesiredStepId: string | undefined;
  transitionPhase: SteppedLoadTransitionPhase;
};

// Kind type-guard: "stepped load" is a yes/no capability = presence of a
// `steppedLoadProfile`. After a positive branch the consumer reads
// `steppedLoadProfile` and `planningPowerKw` as required (no `?.` / `!`). The
// predicate proves exactly that narrowed shape, so the guard is sound. Dedicated
// overloads narrow the two flat plan device types to their named `Stepped*`
// slices; the generic overload preserves any other caller's variable type and
// intersects it with `SteppedLoadKind`.
//
// The runtime predicate is delegated to the browser-safe `isSteppedLoadSnapshot`
// so there is exactly one definition of "is this a stepped load" — this module
// owns only the plan-layer narrowing, the way `isTemperaturePlanDevice` owns
// its own.
export function isSteppedLoadDevice(device: DevicePlanDevice): device is SteppedPlanDevice;
export function isSteppedLoadDevice(device: PlanInputDevice): device is SteppedPlanInputDevice;
// Union overload for the dual-read fallback sites that hold a
// `PlanInputDevice | DevicePlanDevice` and cannot resolve one of the singles.
export function isSteppedLoadDevice(
  device: PlanInputDevice | DevicePlanDevice,
): device is SteppedPlanInputDevice | SteppedPlanDevice;
export function isSteppedLoadDevice<T extends SteppedDiscriminantProbe>(
  device: T,
): device is T & SteppedLoadKind;
export function isSteppedLoadDevice(
  device: SteppedDiscriminantProbe | PlanInputDevice | DevicePlanDevice,
): boolean {
  // `steppedLoadProfile` is only typed on the stepped variant of each device
  // union; widen to the probe shape to read it un-narrowed (the runtime field
  // is simply absent on the non-stepped variants, so the probe read is sound).
  //
  // What the shared predicate asks is PRESENCE, nothing more — this is a type
  // guard, not a validator. Whether the ladder is USABLE stays the producer's
  // question, already answered there; do not re-ask it here. The argument for
  // that lives with the one definition, on `isSteppedLoadSnapshot`.
  return isSteppedLoadSnapshot(device as SteppedDiscriminantProbe);
}

type ObservedOnOffDevice = {
  // Present so the all-optional shape shares a property with every plan-device
  // union member (TS weak-type check); not read by the predicate itself.
  id?: string;
  currentOn?: boolean;
  steppedLoadProfile?: SteppedLoadProfile;
  selectedStepId?: string;
};

/**
 * Kind-aware "is this device observed off?" — the faithful successor of the
 * retired `isObservedOff`. On/off is a binary question for a binary device (read
 * the resolved `currentOn`, which already folds the stepped-off step for a
 * binary+stepped device) and a STEP question for a step-only stepper (no binary
 * handle, so no `currentOn`): parked at the off step ⇒ off. A device with neither
 * a binary handle nor a step (or at an unknown step) is not off.
 */
export const isPlanDeviceObservedOff = (device: ObservedOnOffDevice): boolean => (
  isBinaryPlanDevice(device)
    ? !device.currentOn
    : isSteppedDeviceAtOffStep(device)
);

/**
 * Kind-aware "is this device observed on?" — successor of the retired
 * `isObservedOn`. Binary devices read `currentOn === true`; a step-only stepper
 * is on iff parked at an active (non-off) step. Mirrors {@link isPlanDeviceObservedOff}:
 * an unknown/invalid step is neither off nor on.
 */
export const isPlanDeviceObservedOn = (device: ObservedOnOffDevice): boolean => (
  isBinaryPlanDevice(device)
    ? device.currentOn === true
    : isSteppedDeviceAtActiveStep(device)
);

const getSteppedLoadProfileForDevice = (
  device: SteppedDiscriminantProbe | PlanInputDevice | DevicePlanDevice,
): SteppedLoadProfile | null => {
  // All three input shapes carry `steppedLoadProfile` only on their stepped
  // variant; treat the value as the probe shape for the guard + read. The guard
  // proves the profile, so the read is plain.
  const probe = device as SteppedDiscriminantProbe;
  return isSteppedLoadDevice(probe) ? probe.steppedLoadProfile : null;
};

export const resolveSteppedLoadInitialDesiredStepId = (
  device: Pick<StepCapableDevice, 'steppedLoadProfile'> & StepIdentityFields,
): string | undefined => {
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return undefined;
  const selectedStep = getSteppedLoadStep(profile, device.selectedStepId);
  if (selectedStep) return selectedStep.id;
  // An authored range can exclude the physically observed step. Start at an
  // allowed active rung without relabeling that observation as already there.
  return device.selectedStepId === undefined ? undefined : getSteppedLoadLowestActiveStep(profile)?.id;
};

/* eslint-disable complexity, sonarjs/cognitive-complexity --
   stepped-load transition decision table: mutually-exclusive shed/restore/step
   cases read clearer as one top-to-bottom table than split across helpers. */
export const resolveSteppedLoadTransition = (
  device: StepTransitionCapableDevice,
  plannedDesiredStepId = device.desiredStepId,
): SteppedLoadTransition | null => {
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return null;

  const selectedStep = getSteppedLoadStep(profile, device.selectedStepId);
  const desiredStep = getSteppedLoadStep(profile, plannedDesiredStepId);
  const lowestActiveStep = getSteppedLoadLowestActiveStep(profile);
  // The decided end state, not the policy: only a shed the planner decided
  // ends at the device's off step runs the two-phase step-prep-then-binary-off.
  // A `turn_off` device parked at an intermediate rung falls through to
  // `step_down_while_on`, which leaves the binary axis undemanded.
  if (device.plannedState === 'shed' && device.plannedShedTargetKind === 'binary_off') {
    const commandStepId = lowestActiveStep?.id ?? desiredStep?.id ?? plannedDesiredStepId;
    const stepPrepared = commandStepId !== undefined && selectedStep?.id === commandStepId;
    return {
      effectiveTransition: 'full_shed_to_off',
      stepPreparationPurpose: commandStepId ? 'prepare_for_off' : null,
      binaryTarget: false,
      commandStepId,
      plannedDesiredStepId,
      transitionPhase: stepPrepared ? 'binary_transition' : 'step_preparation',
    };
  }

  if (device.plannedState === 'keep' && device.currentOn === false) {
    const commandStepId = lowestActiveStep?.id ?? desiredStep?.id;
    const stepPrepared = commandStepId !== undefined
      && selectedStep?.id === commandStepId
      && device.reportedStepId === commandStepId;
    return {
      effectiveTransition: 'restore_from_off_at_low',
      stepPreparationPurpose: commandStepId ? 'prepare_for_on' : null,
      binaryTarget: true,
      commandStepId,
      plannedDesiredStepId,
      transitionPhase: stepPrepared ? 'binary_transition' : 'step_preparation',
    };
  }

  const commandStepId = desiredStep?.id;
  if (!selectedStep || !desiredStep || commandStepId === undefined || commandStepId === selectedStep.id) {
    return {
      effectiveTransition: 'steady',
      stepPreparationPurpose: null,
      binaryTarget: null,
      commandStepId,
      plannedDesiredStepId,
      transitionPhase: 'settled',
    };
  }

  return {
    effectiveTransition: desiredStep.planningPowerW < selectedStep.planningPowerW
      ? 'step_down_while_on'
      : 'step_up_while_on',
    stepPreparationPurpose: null,
    binaryTarget: null,
    commandStepId,
    plannedDesiredStepId,
    transitionPhase: 'settled',
  };
};
/* eslint-enable complexity, sonarjs/cognitive-complexity */

/** The device shape both keep-step entries read: the ladder, the step identity and the on/off axis. */
type SteppedKeepDevice = Pick<StepCapableDevice, 'steppedLoadProfile'> & StepIdentityFields & {
  currentState?: string;
  currentOn?: boolean;
  plannedState?: string;
  maximumStepId?: string;
};

/**
 * `resolveSteppedKeepDesiredStepId` with this cycle's decision — `plannedState`
 * and the step the planner wants — passed beside the device instead of stamped
 * onto a copy of it. The planner calls this one: it decides those two for an
 * INPUT device, and copying the whole device to carry them cost a device copy
 * per stepped device per build. The executor, which holds a plan device that
 * already carries both, uses the two-argument form.
 */
const resolveUncappedKeepStepId = (
  device: SteppedKeepDevice,
  plannedState: string | undefined,
  desiredStepId: string | undefined,
  /**
   * A device this one yields to is limited this cycle (`isFairnessLimited`): any
   * other device, or for a boosted device one ranked above it. Fairness then
   * clamps the keep step to the lowest active rung.
   */
  fairnessLimited: boolean,
  /**
   * A boost is live: it raises the keep step and bypasses the surplus ceiling.
   * It is never a bypass of the fairness clamp; `fairnessLimited` already leaves
   * out the lower-priority devices a boost may take power from.
   */
  boostActive: boolean,
  /**
   * The rung this cycle's surplus allocation bought a surplus-TRACKING device
   * (`PlanEngineState.surplusTrackingByDevice`), resolved by the producer and
   * passed flat. A CEILING, never a target: it can only lower the answer, so
   * capacity shedding stays the ceiling above it and the ordinary keep logic
   * still owns everything below.
   */
  surplusCeilingStepId: string | undefined,
): string | undefined => {
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return desiredStepId;
  if (plannedState !== 'keep') return desiredStepId;

  const lowestActiveStep = getSteppedLoadLowestActiveStep(profile);
  if (!lowestActiveStep) return desiredStepId;
  const lowestActiveStepId = lowestActiveStep.id;

  // On/off is kind-aware: a binary stepper reads `currentOn`, a step-only stepper
  // the step axis. A strict `currentOn === true/false` would skip BOTH branches
  // for a step-only device (no `currentOn`) and fall through to the reported-step
  // path below, abandoning an in-flight step-down toward `desiredStepId`.
  if (isPlanDeviceObservedOn(device)) {
    const baseStepId = desiredStepId && isSteppedLoadOffStep(profile, desiredStepId)
      ? lowestActiveStepId
      : desiredStepId;
    // Boost bypasses the surplus ceiling deliberately: a boost is a live demand
    // the owner (or a smart task) asked for, and "use only your own sun" must not
    // outrank it. It does not outrank a device ranked above it: while one is
    // limited, the boosted device is clamped like any other (owner ruling
    // 2026-11-03).
    if (boostActive) {
      const boostedStepId = resolveHigherSteppedLoadStepId(profile, baseStepId, device.selectedStepId)
        ?? lowestActiveStepId;
      return clampToLowestActiveWhenFairnessLimited(profile, boostedStepId, lowestActiveStep, fairnessLimited);
    }
    return clampToSurplusCeiling(profile, clampToLowestActiveWhenFairnessLimited(
      profile, baseStepId, lowestActiveStep, fairnessLimited,
    ), surplusCeilingStepId);
  }

  if (isPlanDeviceObservedOff(device)) {
    return clampToSurplusCeiling(profile, lowestActiveStepId, surplusCeilingStepId);
  }

  const selectedStep = getSteppedLoadStep(profile, device.selectedStepId);
  if (!selectedStep || selectedStep.planningPowerW <= 0) {
    return clampToSurplusCeiling(profile, lowestActiveStepId, surplusCeilingStepId);
  }
  return clampToSurplusCeiling(profile, clampToLowestActiveWhenFairnessLimited(
    profile, selectedStep.id, lowestActiveStep, fairnessLimited,
  ), surplusCeilingStepId);
};

export const resolveSteppedKeepDesiredStepIdFor = (
  device: SteppedKeepDevice,
  plannedState: string | undefined,
  desiredStepId: string | undefined,
  fairnessLimited: boolean,
  boostActive: boolean,
  surplusCeilingStepId: string | undefined,
): string | undefined => {
  const ordinary = resolveUncappedKeepStepId(
    device, plannedState, desiredStepId, fairnessLimited, boostActive, surplusCeilingStepId,
  );
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile || plannedState !== 'keep') return ordinary;
  if (ordinary === undefined || device.maximumStepId === undefined) return ordinary;
  return clampStepToMaximum(
    { steppedLoadProfile: profile, maximumStepId: device.maximumStepId }, getSteppedLoadStep(profile, ordinary),
  )?.id ?? ordinary;
};

/** The highest rung admission may offer, without narrowing the observed ladder. */
export const resolveHighestPermittedStep = (
  device: Pick<SteppedPlanDevice, 'steppedLoadProfile' | 'maximumStepId'>,
): SteppedLoadStep | null => device.maximumStepId === undefined
  ? getSteppedLoadHighestStep(device.steppedLoadProfile)
  : getSteppedLoadStep(device.steppedLoadProfile, device.maximumStepId);

export const clampStepToMaximum = (
  device: { steppedLoadProfile: SteppedLoadProfile; maximumStepId?: string },
  step: SteppedLoadStep | null,
): SteppedLoadStep | null => {
  const maximum = getSteppedLoadStep(device.steppedLoadProfile, device.maximumStepId);
  return step && maximum && isSteppedLoadStepBelow(device, maximum.id, step.id) ? maximum : step;
};

export const resolveMaximumStepKw = (device: StepCapableDevice & { maximumStepId?: string }): number | undefined => {
  if (!device.maximumStepId || !isSteppedLoadDevice(device)) return undefined;
  const step = getSteppedLoadStep(device.steppedLoadProfile, device.maximumStepId);
  return step ? step.planningPowerW / 1000 : undefined;
};

export const resolveSteppedKeepDesiredStepId = (
  device: SteppedKeepDevice,
): string | undefined => resolveSteppedKeepDesiredStepIdFor(
  device,
  device.plannedState,
  device.desiredStepId,
  false,
  false,
  undefined,
);

/**
 * Lower `stepId` to the surplus allocation's rung when it sits above it. Never
 * raises: a device already below its allocation stays where it is, so the
 * ceiling can only ever cost the device power, never hand it any. That
 * one-directionality is what keeps this an admission term rather than an
 * actuation decision (`lib/plan/shedding/AGENTS.md` — "express it as an
 * admission term instead").
 */
const clampToSurplusCeiling = (
  profile: SteppedLoadProfile,
  stepId: string | undefined,
  surplusCeilingStepId: string | undefined,
): string | undefined => {
  if (surplusCeilingStepId === undefined || stepId === undefined) return stepId;
  if (stepId === surplusCeilingStepId) return stepId;
  const ceilingStep = getSteppedLoadStep(profile, surplusCeilingStepId);
  const step = getSteppedLoadStep(profile, stepId);
  if (!ceilingStep || !step) return stepId;
  return step.planningPowerW > ceilingStep.planningPowerW ? ceilingStep.id : stepId;
};

const resolveHigherSteppedLoadStepId = (
  profile: SteppedLoadProfile,
  firstStepId: string | undefined,
  secondStepId: string | undefined,
): string | undefined => {
  const firstStep = getSteppedLoadStep(profile, firstStepId);
  const secondStep = getSteppedLoadStep(profile, secondStepId);
  if (!firstStep) return secondStep?.id;
  if (!secondStep) return firstStep.id;
  return secondStep.planningPowerW > firstStep.planningPowerW ? secondStep.id : firstStep.id;
};

// docs/technical.md:222 — "While any other managed device is still limited, stepped devices
// are capped at their lowest non-zero step." Symmetric to applyKeepInvariantShedBlock on the
// restore path: if a stepped device is currently above lowest-non-zero and a device it yields
// to is being limited this cycle (`isFairnessLimited`: for a boosted device, only one ranked
// above it), clamp the keep desired step down so the executor issues a step-down command
// (e.g. medium -> low) instead of holding the higher step.
export const clampToLowestActiveWhenFairnessLimited = (
  profile: SteppedLoadProfile,
  stepId: string | undefined,
  lowestActiveStep: SteppedLoadStep,
  fairnessLimited: boolean,
): string | undefined => {
  if (!fairnessLimited || !stepId) return stepId;
  if (stepId === lowestActiveStep.id) return stepId;
  const step = getSteppedLoadStep(profile, stepId);
  if (!step || step.planningPowerW <= lowestActiveStep.planningPowerW) return stepId;
  return lowestActiveStep.id;
};

/**
 * The highest ACTIVE rung whose nameplate power fits inside `budgetKw`, or
 * `null` when even the ladder floor does not fit. Off steps are never answered —
 * "no rung fits" is the caller's decision to make, and for the surplus allocator
 * it is exactly the question the floor policy settles.
 *
 * Nameplate, not the learned figure, for the reason in `resolveStepChangeKw`: a
 * rung is fitted into room at what it may draw, and a learned figure is only ever
 * at or below that.
 */
export const resolveHighestStepWithinKw = (
  // The same probe-or-device union as `getSteppedLoadProfileForDevice`: a bare
  // `Pick<StepCapableDevice, 'steppedLoadProfile'>` is a weak type, which a
  // non-stepped plan device does not satisfy.
  device: SteppedDiscriminantProbe | PlanInputDevice | DevicePlanDevice,
  budgetKw: number,
): SteppedLoadStep | null => {
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return null;
  if (!Number.isFinite(budgetKw)) return null;
  let best: SteppedLoadStep | null = null;
  for (const step of sortSteppedLoadSteps(profile.steps)) {
    if (isSteppedLoadOffStep(profile, step.id)) continue;
    if (step.planningPowerW <= 0) continue;
    if (step.planningPowerW / 1000 > budgetKw) continue;
    if (best === null || step.planningPowerW > best.planningPowerW) best = step;
  }
  return best;
};

export const getSteppedLoadNextRestoreStep = (
  device: Pick<StepCapableDevice, 'steppedLoadProfile'> & StepIdentityFields
  & Pick<PlanInputDevice, 'maximumStepId'> & { currentState?: string; currentOn?: boolean },
) => {
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return null;

  // `currentOn === false` is a shortcut to the restore step; a step-only stepper
  // (no `currentOn`) skips it and falls to the next-higher path below. That stays
  // correct ONLY while the off step is the lowest step in the profile, so "next
  // higher from off" == the restore step (lowest active). A profile with extra
  // zero-power sub-steps below the first active step would break the equivalence.
  if (device.currentOn === false) {
    return getSteppedLoadRestoreStep(profile);
  }

  const highestStepId = device.maximumStepId ?? getSteppedLoadHighestStep(profile)?.id;
  return getSteppedLoadNextHigherStep(profile, device.selectedStepId, highestStepId);
};

export const getSteppedLoadShedTargetStep = (
  device: Pick<StepCapableDevice, 'steppedLoadProfile'> & StepIdentityFields
  & { currentState?: string; currentOn?: boolean },
  shedAction: 'turn_off' | 'set_step',
  currentDesiredStepId?: string,
): ReturnType<typeof getSteppedLoadStep> => {
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return null;
  const currentStep = getSteppedLoadStep(profile, currentDesiredStepId ?? device.selectedStepId);
  if (!currentStep) return null;

  const targetStep = shedAction === 'set_step'
    ? getSteppedLoadLowestActiveStep(profile) // set_step = lowest active step (never increases load)
    : getSteppedLoadOffStep(profile) ?? getSteppedLoadLowestStep(profile);
  if (!targetStep) return null;

  if (device.currentOn === false) {
    return targetStep;
  }

  const lowestActiveStep = getSteppedLoadLowestActiveStep(profile);
  const nextLowerStep = lowestActiveStep
    ? getSteppedLoadNextLowerStep(profile, currentStep.id, lowestActiveStep.id)
    : null;
  if (nextLowerStep) return nextLowerStep;

  return currentStep.planningPowerW <= targetStep.planningPowerW ? currentStep : targetStep;
};

export const resolveSteppedLoadSheddingTarget = (params: {
  device: StepSheddingCapableDevice;
  targetStep: SteppedLoadStep | null;
}): {
  steppedProfile: SteppedLoadProfile;
  selectedStep: SteppedLoadStep;
  clampedTargetStep: SteppedLoadStep;
  hasUnconfirmedLowerDesiredStep: boolean;
} | null => {
  const { device, targetStep } = params;
  const steppedProfile = getSteppedLoadProfileForDevice(device);
  if (!steppedProfile) return null;
  const selectedStep = getSteppedLoadStep(steppedProfile, device.selectedStepId);
  if (!selectedStep) return null;
  const desiredStep = resolveUnconfirmedLowerDesiredStep(device, steppedProfile, selectedStep);
  const staleLowerDesiredStep = hasStaleLowerDesiredStep(device, steppedProfile, selectedStep);
  const clampedTargetStep = clampSteppedShedTarget(targetStep, desiredStep);
  if (!clampedTargetStep || clampedTargetStep.id === selectedStep.id) return null;
  return {
    steppedProfile,
    selectedStep,
    clampedTargetStep,
    hasUnconfirmedLowerDesiredStep: desiredStep !== null || staleLowerDesiredStep,
  };
};

export const resolveSteppedLoadPlanningKw = (
  // Accepts a "might be stepped" probe OR a concrete plan device union; the
  // concrete arms avoid the weak-type "no overlapping property" error that a
  // bare `SteppedDiscriminantProbe` (single optional) would trigger for a
  // non-weak `PlanInputDevice` argument.
  device: SteppedDiscriminantProbe | PlanInputDevice | DevicePlanDevice,
  stepId?: string,
): number => {
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return 0;
  return resolveSteppedLoadPlanningPowerKw(profile, stepId) ?? 0;
};

// Pricing a step change reads the meter (`resolveStepChangeBeforeKw`), so only a
// device with a power axis can be priced: `MeteredKind`, reached through
// `isMeteredPlanDevice`.
type StepChangeDevice =
  & Pick<StepCapableDevice, 'steppedLoadProfile'>
  & MeteredKind
  & StepIdentityFields
  & Pick<PlanInputDevice, 'isEvCharger'>
  & { currentOn?: boolean };

/**
 * What a from -> to step change is expected to alter, in kW. Non-negative in
 * both directions: `down` is relief the change releases, `up` is the draw it
 * commits to. The sign lives in `direction` so no caller has to remember which
 * way a bare number pointed.
 */
export type StepChange =
  | { direction: 'none'; deltaKw: 0 }
  | { direction: 'down' | 'up'; deltaKw: number };

const NO_STEP_CHANGE: StepChange = { direction: 'none', deltaKw: 0 };

/**
 * THE step-change price. Shedding asks it what a descent releases, restore asks
 * it what a climb commits, and there is nothing else to ask: one delta, one set
 * of rules, one place where the meter and the step model are reconciled.
 *
 * Two sources can answer "what is this device drawing now": the meter
 * (`currentDrawKw`) and the model (the nameplate `planningPowerW` of the step it
 * reports being on). Only the model can answer the after-side, since the meter
 * has not seen that rung yet. The direction of the change decides which one owns
 * the before-side, because the two directions have opposite pessimism:
 *
 * - Going DOWN we are counting on watts to go away, and **the meter is the
 *   bound**: a device cannot release more than it is drawing. Clamping the
 *   before-side to the model as well under-credits a descent whenever the step
 *   report is the stale half — a 3.645 kW charger reporting `6a` (1.38 kW
 *   nameplate) had a full turn-off priced at 1.38 kW, so the selection loop went
 *   on shedding devices the owner ranked higher against 2.27 kW of deficit that
 *   was already freed.
 * - Going UP we are counting on room to add watts, so the before-side takes the
 *   SMALLER of the two: over-stating what is already accounted for under-states
 *   the commitment, and admits a device into a breach.
 *
 * Climbs reserve nameplate; descents never credit more than measured draw.
 *
 * What this deliberately does NOT do is let the model out-price the meter on a
 * descent. A reading below what the reported step should draw has two readings —
 * a stale meter (2026-08-05, `inc_26449fb9`) or a device genuinely idle at its
 * setpoint, which is ordinary behaviour for a thermostat or a tapering charger —
 * and they are indistinguishable from one sample. Crediting the model would
 * declare a breach closed on watts that were never flowing; crediting the meter
 * under-credits a stale one, which the ladder already covers by walking to a
 * deeper rung.
 *
 * The model is the rung's NAMEPLATE, never its learned power, on both lanes and
 * both sides. The calibration store's figure is capped at nameplate and learns
 * from whatever samples it accepts: on 2026-10-01 a charger's `6a` rung had
 * learned 0.79 kW from trickle readings while it drew 1.13-1.36 kW, and a resume
 * from off was admitted at 0.79 kW into room the rung did not fit. Nameplate on a
 * climb's after-side commits what the rung may draw. On a descent's after-side it
 * stays at nameplate for ordinary loads and single-phase EV profiles. On an
 * EV profile that may supply more phases than the car uses, descents scale the
 * target by the measured-to-nameplate ratio. Relief remains bounded by observed draw,
 * and the device's telemetry qualifies delivery of the selected reduction.
 * Learned step power answers how fast a smart task delivers energy
 * (`lib/objectives`), not how much room a rung needs.
 */
export function resolveStepChangeKw(
  device: StepChangeDevice,
  fromStepId: string | undefined,
  toStepId: string | undefined,
): StepChange {
  if (!isSteppedLoadDevice(device)) return NO_STEP_CHANGE;
  const effectiveFromStepId = fromStepId ?? device.selectedStepId;
  // A device the producer resolved as off is AT zero, whatever step it still
  // reports — both for where the change starts and for what is flowing. Reading
  // the reported step as the from-position would make a restore look like a
  // descent (`medium` -> `low` runs down the ladder, but from off it is a
  // climb) and answer nothing for a device about to start drawing.
  const observedOff = device.currentOn === false;

  // Direction comes from the ladder's ORDER, not from watts:
  // `normalizeSteppedLoadProfile` dedupes step IDs but not wattages, so a
  // hand-configured profile can carry two distinct rungs at the same
  // `planningPowerW`. Comparing watts calls that transition "no change", and the
  // restore lane then never commands the tied rung and stalls before every rung
  // above it. `sortSteppedLoadSteps` breaks the tie by id, so the order is total
  // and both rungs are reachable.
  const fromIndex = observedOff ? OFF_LADDER_INDEX : resolveStepIndex(device, effectiveFromStepId);
  const toIndex = resolveStepIndex(device, toStepId);
  if (toIndex === fromIndex) return NO_STEP_CHANGE;
  const direction = toIndex < fromIndex ? 'down' : 'up';

  const beforeKw = observedOff
    ? 0
    : resolveStepChangeBeforeKw(device, effectiveFromStepId, direction);
  const targetNameplateKw = resolveSteppedLoadPlanningKw(device, toStepId);
  // An EV preset can describe more phases than the connected car uses.
  // Admission still needs the full nameplate.
  const afterKw = device.isEvCharger && direction === 'down'
    ? scaleSteppedDescentTargetKw(
      device.steppedLoadProfile,
      targetNameplateKw,
      beforeKw,
      resolveSteppedLoadPlanningKw(device, effectiveFromStepId),
    )
    : targetNameplateKw;
  const deltaKw = direction === 'down'
    ? Math.max(0, beforeKw - afterKw)
    : Math.max(0, afterKw - beforeKw);
  return { direction, deltaKw };
}

/** Price an EV descent from its reference rung; later holds retain that decision-time reference. */
export function scaleSteppedDescentTargetKw(
  profile: SteppedLoadProfile,
  targetNameplateKw: number,
  referenceDrawKw: number,
  referenceNameplateKw: number,
): number {
  // A one-phase car drawing below its amp cap can keep drawing as much after a cap reduction.
  if (resolveOperatingChargingPhases(profile) === 1) return targetNameplateKw;
  const scale = referenceNameplateKw > 0 && referenceDrawKw > 0
    ? Math.min(1, referenceDrawKw / referenceNameplateKw)
    : 1;
  return targetNameplateKw * scale;
}

/**
 * Below every rung: where a device the producer resolved as off sits, and where
 * a step id the profile does not carry resolves to. Both mean "not on the
 * ladder", and both make any real rung a climb.
 */
const OFF_LADDER_INDEX = -1;

/** A step's position on the device's ladder, gentlest first. */
function resolveStepIndex(
  device: Pick<StepCapableDevice, 'steppedLoadProfile'>,
  stepId: string | undefined,
): number {
  if (stepId === undefined) return OFF_LADDER_INDEX;
  const profile = getSteppedLoadProfileForDevice(device);
  if (!profile) return OFF_LADDER_INDEX;
  return sortSteppedLoadSteps(profile.steps).findIndex((step) => step.id === stepId);
}

/** What the device is drawing now, as far as the evidence allows. */
function resolveStepChangeBeforeKw(
  device: StepChangeDevice,
  fromStepId: string | undefined,
  direction: 'down' | 'up',
): number {
  const modelKw = resolveSteppedLoadPlanningKw(device, fromStepId);
  const measuredKw = Math.max(0, device.currentDrawKw);
  // A zero reading at a running step is not evidence of idleness — an
  // unreadable meter resolves to 0 as well, and a device mid-cycle or throttled
  // reads zero while still committed to its rung. On a descent the model is the
  // only usable estimate either way. A climb takes the cautious end instead:
  // nothing of this rung is in the whole-home total, so the climb commits the
  // target's full nameplate, as it does from off. A paused car on `6a` that
  // resumes at `10a` adds the whole 2.3 kW, not 2.3 minus the 1.38 it was not
  // drawing.
  if (measuredKw <= 0) return direction === 'up' ? 0 : modelKw;
  return direction === 'down' ? measuredKw : Math.min(measuredKw, modelKw);
}

/** Whether `stepId` sits below `referenceStepId` on the device's ladder — position, not watts. */
export function isSteppedLoadStepBelow(
  device: Pick<StepCapableDevice, 'steppedLoadProfile'>,
  stepId: string,
  referenceStepId: string,
): boolean {
  return resolveStepIndex(device, stepId) < resolveStepIndex(device, referenceStepId);
}

function resolveUnconfirmedLowerDesiredStep(
  device: StepSheddingCapableDevice,
  steppedProfile: SteppedLoadProfile,
  selectedStep: SteppedLoadStep,
): SteppedLoadStep | null {
  const desiredStep = getSteppedLoadStep(steppedProfile, device.desiredStepId);
  if (!desiredStep) return null;
  if (desiredStep.id === selectedStep.id) return null;
  if (desiredStep.planningPowerW >= selectedStep.planningPowerW) return null;
  if (!device.stepCommandPending) return null;
  return desiredStep;
}

function hasStaleLowerDesiredStep(
  device: StepSheddingCapableDevice,
  steppedProfile: SteppedLoadProfile,
  selectedStep: SteppedLoadStep,
): boolean {
  if (device.stepCommandPending || device.stepCommandStatus !== 'stale') return false;
  const desiredStep = getSteppedLoadStep(steppedProfile, device.desiredStepId);
  if (!desiredStep) return false;
  if (desiredStep.id === selectedStep.id) return false;
  return desiredStep.planningPowerW < selectedStep.planningPowerW;
}

function clampSteppedShedTarget(
  targetStep: SteppedLoadStep | null,
  desiredStep: SteppedLoadStep | null,
): SteppedLoadStep | null {
  if (!targetStep) return null;
  if (!desiredStep) return targetStep;
  return desiredStep.planningPowerW <= targetStep.planningPowerW ? desiredStep : targetStep;
}
