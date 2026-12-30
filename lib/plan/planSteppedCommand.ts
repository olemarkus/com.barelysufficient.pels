import type { DevicePlan, SteppedPlanDevice } from './planTypes';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { isBinaryPlanDevice } from './planBinaryDevice';
import { isWaitingAfterRefusal } from './admission/binaryCommandReachability';
import { isMeteredPlanDevice } from './planMeteredDevice';
import { isPlanDeviceObservedOff, isPlanDeviceObservedOn, isSteppedLoadDevice,
  resolveSteppedKeepDesiredStepId, resolveSteppedLoadTransition, type SteppedLoadTransition } from './planSteppedLoad';
import {
  allowsSteppedLoadKeepInvariantRestore, isRestoreAdmissionHoldReason,
} from '../planContract/planDecisionSemantics';
import type {
  PlannedBinaryDrive, PlannedSteppedCommand, PlannedStepBaseline, PlannedStepDesiredState, PlannedShedTarget,
  PlannedStepTransition,
} from '../planContract/executionPlan';
import {
  getSteppedLoadLowestActiveStep, getSteppedLoadStep, isSteppedLoadOffStep,
} from '../../packages/shared-domain/src/deviceControlProfiles';
type PlanDevice = DevicePlan['devices'][number];
type PlanningSteppedState = {
  stepId?: string;
  stepForShed?: { stepId: string; planningPowerW: number };
};
const resolvePlanDeviceObservedOn = (device: PlanDevice): boolean | null => {
  if (isPlanDeviceObservedOn(device)) return true;
  if (isPlanDeviceObservedOff(device)) return false;
  return null;
};

const isIdleTaskReleaseWithoutAuthority = (dev: PlanDevice): boolean => (
  !dev.control.commandAuthority && dev.deferredReleaseIntent?.kind === 'shed_release'
);

export function buildPlannedSteppedCommand(
  dev: PlanDevice, ordinaryStartsHeld = false,
): PlannedSteppedCommand | undefined {
  if (!isSteppedLoadDevice(dev)) return undefined;
  // A restore hold may allow lowering a controlled device; lack of authority
  // never does. Lifecycle release has its own explicit grant and dispatch path.
  if (!canCommandSteppedDevice(dev)) return undefined;
  const planningCurrent: PlanningSteppedState = {
    stepId: dev.selectedStepId,
    stepForShed: resolveCurrentStepForShed(dev),
  };
  const unknownLimitPreparation = resolveUnknownLimitPreparation(dev, ordinaryStartsHeld);
  const plannedStepId = unknownLimitPreparation?.commandStepId ?? resolveSteppedKeepDesiredStepId(dev);
  const held = blocksSteppedIncrease(dev, ordinaryStartsHeld);
  // The step-only lifecycle release needs the ladder even when the ordinary
  // plan leaves the rung alone. Its dispatcher resolves the release step.
  if (held && !unknownLimitPreparation
    && !permitsHeldStepCommand(dev, planningCurrent, plannedStepId)) return undefined;
  const plannedTransition = unknownLimitPreparation ?? resolveSteppedLoadTransition(dev, plannedStepId);
  const desiredStepId = resolveDesiredStepId(dev, planningCurrent, plannedStepId, plannedTransition);
  const desired = { stepId: desiredStepId, plannedStepId };
  // A held step-down moves the step only, and only down (`stepDirection`): the
  // hold still blocks the binary axis, so a device read off at dispatch is not
  // turned on.
  const desiredOn = held ? null
    : withholdRefusedStop(dev, resolveDesiredOn(dev, plannedTransition, desiredStepId));
  if (isUnderspecifiedSetStepShedIntent(dev, desired)) return undefined;
  const transition = plannedTransition && desiredMatchesTransition(desired, desiredOn, plannedTransition)
    ? toPlannedStepTransition(plannedTransition)
    : null;
  const intent: PlannedSteppedCommand = {
    id: dev.id,
    name: dev.name,
    steppedLoadProfile: dev.steppedLoadProfile,
    controlAdapter: dev.controlAdapter,
    plannedShedTarget: toPlannedShedTarget(dev.plannedShedTargetKind),
    desired,
    stepDirection: resolveStepDirection(dev, held || unknownLimitPreparation !== null),
    // The binary axis is attached ONLY when this cycle's decision moves it.
    // `resolveDesiredOn` answers `null` for the steady / step-up / step-down
    // transitions, where the plan has something to say about the step and
    // nothing about the on/off handle — previously that `null` travelled as a
    // third value every consumer re-interpreted through `!== true`.
    transition,
  };
  return withBinaryDrive(intent, desiredOn);
}

function resolveStepDirection(device: PlanDevice, holding: boolean): PlannedSteppedCommand['stepDirection'] {
  // A shed target picked against the planning rung can be above the live report.
  const waitingStepShed = device.waitingForTaskPlan && device.plannedShedTargetKind === 'step';
  return holding || waitingStepShed ? 'down_only' : 'any';
}

function canCommandSteppedDevice(dev: SteppedPlanDevice): boolean {
  return dev.plannedState !== 'inactive'
    && (dev.control.commandAuthority || dev.deferredReleaseIntent !== undefined);
}

function permitsHeldStepCommand(
  dev: SteppedPlanDevice, current: PlanningSteppedState, plannedStepId: string | undefined,
): boolean {
  return isIdleTaskReleaseWithoutAuthority(dev) || isKeptStepDown(dev, current, plannedStepId);
}

function withBinaryDrive(
  intent: PlannedSteppedCommand, desiredOn: boolean | null,
): PlannedSteppedCommand & Partial<PlannedBinaryDrive> {
  return desiredOn === null ? intent : { ...intent, desiredOn };
}

/**
 * A native limit can need preparation while its old target is withheld. Its
 * lowest planning fallback is no evidence that the running device has reached
 * that limit: the meter can still show a higher draw. Decide a downward limit
 * preparation from that draw without publishing a reported rung or starting it.
 */
function resolveUnknownLimitPreparation(
  dev: SteppedPlanDevice, ordinaryStartsHeld: boolean,
): SteppedLoadTransition | null {
  // Only a hold or a decided step shed needs the lower limit. An unheld keep
  // initializes its unknown step through the ordinary planned step.
  // A device the silent-meter hold left as it is keeps its level too: the
  // preparation would lower a running charger the notice says was left alone.
  if (dev.reason?.code === PLAN_REASON_CODES.meterSilentHold) return null;
  const heldKeep = dev.plannedState === 'keep' && (ordinaryStartsHeld || isHeldByPlanReason(dev));
  if (!dev.control.commandAuthority || (!heldKeep && dev.plannedShedTargetKind !== 'step')
    || dev.controlAdapter?.activationOrder !== 'current_before_start'
    || !isPlanDeviceObservedOn(dev) || dev.reportedStepId !== undefined || !isMeteredPlanDevice(dev)) return null;
  const lowest = getSteppedLoadLowestActiveStep(dev.steppedLoadProfile);
  if (!lowest || dev.currentDrawKw * 1000 <= lowest.planningPowerW) return null;
  return {
    effectiveTransition: 'step_down_while_on', stepPreparationPurpose: null, binaryTarget: null,
    commandStepId: lowest.id, plannedDesiredStepId: lowest.id, transitionPhase: 'step_preparation',
  };
}

/**
 * Producer-resolved current fallback from the plan device. Used by the
 * device-projection only when the device has no observation this cycle; the
 * resolution (effective on + effective step) lives here, in the producer layer,
 * so the executor never re-derives a planning fallback.
 */
export function resolveSteppedLoadCurrentFallback(
  dev: PlanDevice,
): PlannedStepBaseline | undefined {
  if (!isSteppedLoadDevice(dev)) return undefined;
  return {
    on: resolvePlanDeviceObservedOn(dev),
    stepId: dev.selectedStepId,
  };
}

/**
 * The producer-decided end state (`plannedShedTargetKind`). A `step` end state's
 * rung is the command's `desired.stepId` — see `PlannedShedTarget`.
 */
const toPlannedShedTarget = (
  kind: PlanDevice['plannedShedTargetKind'],
): PlannedShedTarget | undefined => (kind === undefined ? undefined : { kind });

/**
 * The transition without the step ids it was resolved from: it is kept only
 * when its command step is `desired.stepId` (`desiredMatchesTransition`), and
 * its planned step is `desired.plannedStepId` by construction.
 */
const toPlannedStepTransition = (
  transition: SteppedLoadTransition,
): PlannedStepTransition => ({
  effectiveTransition: transition.effectiveTransition,
  stepPreparationPurpose: transition.stepPreparationPurpose,
  binaryTarget: transition.binaryTarget,
  transitionPhase: transition.transitionPhase,
});

// A shed the plan decided should end at a step, for which no step could be
// resolved, is not actionable — drop the intent rather than emit a destination
// the executor cannot converge on.
const isUnderspecifiedSetStepShedIntent = (
  dev: PlanDevice,
  desired: PlannedStepDesiredState,
): boolean => (
  dev.plannedShedTargetKind === 'step'
  && desired.stepId === undefined
);

const resolveDesiredStepId = (
  dev: SteppedPlanDevice,
  current: PlanningSteppedState,
  plannedStepId: string | undefined,
  plannedTransition: ReturnType<typeof resolveSteppedLoadTransition>,
): string | undefined => {
  const desiredStepId = plannedTransition?.commandStepId ?? plannedStepId;
  if (dev.plannedState !== 'shed' || !desiredStepId) return desiredStepId;

  const desiredStep = getSteppedLoadStep(dev.steppedLoadProfile, desiredStepId);
  const currentPowerW = current.stepForShed?.planningPowerW ?? 0;
  if (!desiredStep || desiredStep.planningPowerW <= currentPowerW) return desiredStepId;
  return current.stepId;
};

const desiredMatchesTransition = (
  desired: PlannedStepDesiredState,
  desiredOn: boolean | null,
  transition: ReturnType<typeof resolveSteppedLoadTransition>,
): boolean => {
  if (!transition) return false;
  if (desired.stepId !== transition.commandStepId) return false;
  return transition.binaryTarget === null || desiredOn === transition.binaryTarget;
};

// A device that refused its last stop gets no stop until its backoff ends; its
// step still moves (`admission/binaryCommandReachability.ts`).
const withholdRefusedStop = (dev: SteppedPlanDevice, desiredOn: boolean | null): boolean | null => (
  desiredOn === false && isWaitingAfterRefusal(dev) ? null : desiredOn
);

const resolveDesiredOn = (
  dev: SteppedPlanDevice,
  plannedTransition: ReturnType<typeof resolveSteppedLoadTransition>,
  desiredStepId: string | undefined,
): boolean | null => {
  if (plannedTransition?.binaryTarget !== null && plannedTransition?.binaryTarget !== undefined) {
    return plannedTransition.binaryTarget;
  }
  // A shed to the off step decides OFF, whatever level the device reports: one
  // that keeps its level across a stop never reads the off step.
  if (dev.plannedState === 'shed' && desiredStepId !== undefined
    && isSteppedLoadOffStep(dev.steppedLoadProfile, desiredStepId)) return false;
  // A KEEP is a decision that the device should be running, so the binary axis
  // is driven ON by that decision — exactly as `buildPlannedBinaryCommand`
  // answers for a kept binary device. It must NOT be read off `current.on`: a
  // DESIRED-state field has to carry a decision, never an observation. The old
  // read made one field mean two things depending on which arm filled it, and
  // let the executor drive a device from stale state. (Not the `inc_26449fb9`
  // shape, which was a LANE-wide exemption from retry suppression and cooldown
  // stamping — this was a field-level leak with no lane and no brake bypass.)
  // Same value in the common case, decided rather than inferred.
  if (dev.plannedState === 'keep') {
    // No binary handle means no binary axis to drive, so the plan drives none:
    // a step-only stepper's restore rides the step axis (see
    // `hasStableSteppedLoadBinaryRestoreActuation`). Answering `true` here would
    // push it through the binary restore lane it has no use for — which is a
    // behaviour change, not a rename.
    if (!isBinaryPlanDevice(dev)) return null;
    if (desiredStepId === undefined) return true;
    return !isSteppedLoadOffStep(dev.steppedLoadProfile, desiredStepId);
  }
  // `null` = this cycle's decision does not move the binary axis. It must NOT
  // fall back to `current.on`: a desired-state field carries a decision, never
  // an observation. A device that moved on its own is an ordinary input — the
  // next whole-home reading rebuilds with it, and the planner answers with an
  // explicit `restore_from_off_at_low` (binaryTarget true) or decides to leave it
  // and shed something else. Inferring it here can only ever produce the first
  // answer, which is the apply-without-decide path `inc_26449fb9` came from
  // (`lib/plan/AGENTS.md`).
  return null;
};

/**
 * The plan holds this device where it is: a restore-admission hold, or a keep
 * reason other than `keep` / `restoreNeed`. Only a kept step-down passes it
 * (`isKeptStepDown`).
 */
const isHeldByPlanReason = (dev: PlanDevice): boolean => (
  Boolean(dev.reason && isRestoreAdmissionHoldReason(dev.reason))
  || Boolean(dev.reason && dev.plannedState === 'keep'
    && dev.reason.code !== PLAN_REASON_CODES.deferredObjectiveWaitingForPlan
    && !allowsSteppedLoadKeepInvariantRestore(dev.reason))
);

const blocksSteppedIncrease = (dev: PlanDevice, ordinaryStartsHeld: boolean): boolean => (
  isHeldByPlanReason(dev)
  || (dev.plannedState === 'keep' && (ordinaryStartsHeld || dev.waitingForTaskPlan === true))
);

/**
 * Owner ruling: a hold blocks raising a device, never lowering it. A kept
 * device the plan sees running, planned to a lower step than its current one,
 * steps down whatever reason the plan carries. A shed device, a step-up and a
 * device observed off stay held. This judges the plan's view; dispatch checks
 * the live report again (`stepDirection: 'down_only'`).
 */
const isKeptStepDown = (
  dev: SteppedPlanDevice,
  current: PlanningSteppedState,
  plannedStepId: string | undefined,
): boolean => {
  if (dev.plannedState !== 'keep' || isPlanDeviceObservedOff(dev) || !current.stepForShed) return false;
  const plannedStep = getSteppedLoadStep(dev.steppedLoadProfile, plannedStepId);
  return plannedStep !== null && plannedStep.planningPowerW < current.stepForShed.planningPowerW;
};

const resolveCurrentStepForShed = (
  dev: SteppedPlanDevice,
): PlanningSteppedState['stepForShed'] => {
  // The command ladder can exclude a physically observed current after the
  // owner tightens its range. Its producer-resolved planning power still prices
  // that selected step; measured draw is not a substitute for step identity.
  const currentStep = getSteppedLoadStep(dev.steppedLoadProfile, dev.selectedStepId);
  return {
    stepId: dev.selectedStepId,
    planningPowerW: currentStep?.planningPowerW ?? dev.planningPowerKw * 1000,
  };
};
