import { isBinaryDrivenIntent } from './executableDesiredState';
import { hasBinaryCommand } from './executablePlan';
import type { DeviceExecutionState, AxisProgress } from '../planContract/deviceExecutionState';
import type { ExecutableObservedDeviceState, UnansweredStepCommands } from './executablePlan';
import { hasTargetCommand, hasReleaseCommand } from './executablePlan';
import { hasPlannedStep, type PlannedDeviceCommands } from '../planContract/executionPlan';
import type { DriftCommandRead } from './driftObservedDevice';
import { getSteppedLoadStep, isSteppedLoadStepOff } from '../../packages/shared-domain/src/deviceControlProfiles';
import {
  resolveExpectedBinaryStateForIntent,
  resolveExpectedBinaryStateForSteppedIntent,
  isPendingBinaryCommandMatchingExpected,
} from './executionExpectations';

export type ExecutionCommandState = Pick<DriftCommandRead, 'binary' | 'step'> & {
  target: { desired: number; failedAttempts?: number } | null;
  /** The tracked step command, when commands for it in a row drew no report of any level. */
  unansweredStepCommands: UnansweredStepCommands;
  rejectedStepCommands?: { readonly stepId: string; readonly count: number };
  /** `PendingBinaryCommandStore.refusedStopsInARow`. */
  refusedStops: number;
};

/**
 * A directly controlled device can be busy for one window. Two unanswered
 * commands in a row mark it unconfirmed.
 */
export const STEP_COMMAND_UNANSWERED_AFTER = 2;

/** One refused stop can be a passing fault. Two in a row are told to the owner. */
const STOP_COMMAND_REFUSED_AFTER = 2;

/** Comparison, never command eligibility. Pending suppression is not settlement. */
function progress<T>(desired: T | null, observed: T | null, pending: boolean): AxisProgress {
  if (desired === null) return 'undriven';
  if (pending) return 'pending';
  if (observed === null) return 'unobserved';
  return Object.is(desired, observed) ? 'settled' : 'unmet';
}

function resolveDesiredBinary(intent: PlannedDeviceCommands): DeviceExecutionState['desiredBinary'] {
  if (hasReleaseCommand(intent)) {
    if (intent.release.kind === 'binary_restore') return 'on';
    if (intent.release.kind === 'binary_release') return 'off';
  }
  if (hasPlannedStep(intent) && !hasBinaryCommand(intent)) {
    return resolveExpectedBinaryStateForSteppedIntent(intent.steppedLoad) ?? null;
  }
  return resolveExpectedBinaryStateForIntent(intent) ?? null;
}

function resolveDesiredStep(intent: PlannedDeviceCommands): string | null {
  if (!hasPlannedStep(intent)) return null;
  const stepped = intent.steppedLoad;
  if (stepped.plannedShedTarget?.kind === 'binary_off') return null;
  return stepped.desired.stepId ?? null;
}

function resolveDesiredTarget(intent: PlannedDeviceCommands): number | null {
  if (!hasTargetCommand(intent)) return null;
  if (hasPlannedStep(intent)) {
    const shed = intent.steppedLoad.plannedShedTarget;
    if (shed !== undefined && shed.kind !== 'target_value') return null;
  }
  if (resolveDesiredBinary(intent) === 'off') return null;
  return intent.target.desired;
}

function resolvePhysicalState(
  observed: ExecutableObservedDeviceState | undefined,
): DeviceExecutionState['physicalState'] {
  if (!observed || (observed.binaryControl === undefined && observed.steppedLoad === null)) return 'not_applicable';
  return observed.observedEffectiveOn ? 'on' : 'off';
}

function resolveBinaryProgress(
  intent: PlannedDeviceCommands,
  desired: DeviceExecutionState['desiredBinary'],
  observed: ExecutableObservedDeviceState | undefined,
  command: DriftCommandRead['binary'],
): AxisProgress {
  let actual: string | null = observed ? resolvePhysicalState(observed) : null;
  const drivesBinary = hasBinaryCommand(intent)
    || (hasPlannedStep(intent) && isBinaryDrivenIntent(intent.steppedLoad))
    || (hasReleaseCommand(intent) && intent.release.kind !== 'shed_release');
  if (drivesBinary) actual = observed?.binaryControl ? observed.observedBinaryAxis : null;
  return progress(desired, actual, desired !== null && isPendingBinaryCommandMatchingExpected(command, desired));
}

function resolveResumeExpected(
  intent: PlannedDeviceCommands,
  desiredBinary: DeviceExecutionState['desiredBinary'],
  desiredStepId: string | null,
): boolean {
  if (desiredBinary === 'off') return false;
  if (desiredBinary === 'on') return true;
  if (!hasPlannedStep(intent)) return false;
  const step = getSteppedLoadStep(intent.steppedLoad.steppedLoadProfile, desiredStepId);
  return step !== null && !isSteppedLoadStepOff(step);
}

function resolveTargetProgress(
  desired: number | null,
  observed: ExecutableObservedDeviceState | undefined,
  command: ExecutionCommandState['target'],
): AxisProgress {
  return progress(desired, observed?.target?.observedValue ?? null, command?.desired === desired);
}

function resolveTargetCommandFailure(
  desired: number | null,
  observed: ExecutableObservedDeviceState | undefined,
  command: ExecutionCommandState['target'],
): DeviceExecutionState['targetCommandFailing'] {
  return desired !== null && command?.desired === desired && (command.failedAttempts ?? 0) >= 2
    && observed?.target?.observedValue !== desired ? { desired } : undefined;
}

function resolveStepCommandRejection(
  desired: string | null,
  observed: string | null,
  rejected: ExecutionCommandState['rejectedStepCommands'],
): DeviceExecutionState['stepCommandRejected'] {
  return desired !== null && rejected?.stepId === desired && rejected.count >= 2 && observed !== desired
    ? true : undefined;
}

// Counted for the step the plan still wants, which the device still does not report: a count
// left over from a step the plan has since moved off says nothing about this one.
// A count left over from a step the plan has moved off says nothing about the
// step it wants now, unless the device has reported no level at all: then no
// command has drawn an answer, and a plan that steps back while it waits to ask
// again (the step-up retry) still has a device that does not report its level.
function isStepCommandUnanswered(
  unanswered: UnansweredStepCommands,
  desiredStepId: string | null,
  observedStepId: string | null,
  stepProgress: AxisProgress,
): boolean {
  if (unanswered.kind === 'flow_unanswered') return stepProgress !== 'settled' || unanswered.stepId === desiredStepId;
  return unanswered.kind === 'unanswered'
    && (unanswered.stepId === desiredStepId || observedStepId === null)
    && stepProgress !== 'settled' && unanswered.count >= STEP_COMMAND_UNANSWERED_AFTER;
}

/**
 * What the intent asks of each setting, in the values the executor sends
 * (a setpoint before the actuator resolves it); `null` where it asks nothing.
 * A held external off asks nothing of any setting.
 */
export type PlannedCommandValues = {
  on_off: boolean | null; level: string | null; temperature: number | null; charging_phases: boolean | null;
};

export function resolvePlannedCommandValues(
  intent: PlannedDeviceCommands,
  externalOffHeld: boolean,
): PlannedCommandValues {
  if (externalOffHeld) return { on_off: null, level: null, temperature: null, charging_phases: null };
  const desiredBinary = resolveDesiredBinary(intent);
  return {
    charging_phases: null,
    on_off: desiredBinary === null ? null : desiredBinary === 'on',
    level: resolveDesiredStep(intent),
    temperature: resolveDesiredTarget(intent),
  };
}

export function resolveDeviceExecutionState(
  intent: PlannedDeviceCommands,
  observed: ExecutableObservedDeviceState | undefined,
  command: ExecutionCommandState,
  externalOffHeld: boolean,
): DeviceExecutionState {
  const desiredBinary = externalOffHeld ? null : resolveDesiredBinary(intent);
  const desiredStepId = externalOffHeld ? null : resolveDesiredStep(intent);
  const desiredTarget = externalOffHeld ? null : resolveDesiredTarget(intent);
  const observedStepId = observed?.steppedLoad?.reportedStepId ?? null;
  const physicalState = resolvePhysicalState(observed);
  const binaryProgress = resolveBinaryProgress(intent, desiredBinary, observed, command.binary);
  const stepProgress = progress(desiredStepId, observedStepId, command.step.kind === 'pending');
  return {
    available: observed?.available === true && intent.projection === 'decided',
    physicalState,
    observedStepId,
    desiredBinary, desiredStepId, binaryProgress, stepProgress,
    targetProgress: resolveTargetProgress(desiredTarget, observed, command.target),
    targetCommandFailing: resolveTargetCommandFailure(desiredTarget, observed, command.target),
    resumeExpected: physicalState === 'off' && resolveResumeExpected(intent, desiredBinary, desiredStepId),
    steppedTransitionPending: hasPlannedStep(intent) && (binaryProgress === 'pending' || stepProgress === 'pending'),
    stepCommandUnanswered: isStepCommandUnanswered(
      command.unansweredStepCommands, desiredStepId, observedStepId, stepProgress,
    ),
    stepCommandRejected: resolveStepCommandRejection(desiredStepId, observedStepId, command.rejectedStepCommands),
    stopCommandRefused: command.refusedStops >= STOP_COMMAND_REFUSED_AFTER
      && observed?.observedBinaryAxis === 'on' ? true : undefined,
    externalOffHeld,
  };
}
