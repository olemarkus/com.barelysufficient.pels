import {
  getSteppedLoadStep,
  isSteppedLoadOffStep,
} from '../../../packages/shared-domain/src/deviceControlProfiles';
import { PLAN_REASON_CODES, type DeviceReason } from '../../../packages/shared-domain/src/planReasonSemantics';
import {
  EV_BLOCK_REASON_CODES, resolveCommandabilityDetail,
} from '../../../packages/shared-domain/src/commandableNowReason';
import { isWaitingAfterRefusal, isWaitingToRetryCommand } from '../admission/binaryCommandReachability';
import type {
  DevicePlanDevice, MeteredDevicePlanDevice, MeteredKind, ShedBehavior, SteppedPlanDevice,
} from '../planTypes';
import { isMeteredPlanDevice } from '../planMeteredDevice';
import { isBinaryPlanDevice } from '../planBinaryDevice';
import { compareDeviceIdAsc, sortByPriorityAsc, sortByPriorityDesc } from '../planSort';
import { isSteppedLoadDevice, isSteppedLoadStepBelow, resolveHighestPermittedStep } from '../planSteppedLoad';
import { buildChargeTargetHoldReason } from '../shedding/chargeTargetHold';
import { resolveShedLever } from '../shedding/shedLever';
import type { TemperatureSetpointsByDevice } from '../../../packages/planner-types/src/temperatureSetpoints';
import type { ShedDecisions } from '../shedDecisions';
import type { StorageLeverState } from '../planState';
import { buildCountdownTiming, buildShedCooldownReason, type RestoreTiming } from './timing';
import type { RestoreLoopState } from './types';

export const NEUTRAL_STARTUP_HOLD_REASON: DeviceReason = { code: PLAN_REASON_CODES.neutralStartupHold };

export type RestoreCandidate =
  | { kind: 'binary' | 'stepped' | 'charging_phase'; device: MeteredDevicePlanDevice }
  | {
    kind: 'setpoint';
    device: MeteredDevicePlanDevice;
    restore(loop: RestoreLoopState): RestoreLoopState;
  }
  | { kind: 'storage'; device: DevicePlanDevice; lever: StorageLeverState };

function isEligibleForLivePowerControl(device: DevicePlanDevice): device is MeteredDevicePlanDevice {
  // Resuming a device is admitting its draw into available power, which only a
  // device with a power reading can be priced for. A temperature device planned
  // without one keeps its setpoint logic and is never a restore, swap or
  // reservation candidate — this is the gate all of those funnel through.
  return isMeteredPlanDevice(device) && !device.lastResort
    && device.control.commandAuthority
    && device.plannedState !== 'shed'
    && device.plannedState !== 'inactive'
    // "Leave off until turned on again": the single gate every restore-candidate
    // predicate funnels through, so excluding the device here removes it from
    // binary restore, stepped restore, headroom reservation, and swap
    // participation at once. The device stays managed and its measured
    // draw still counts toward whole-home power — PELS just never resumes it.
    && device.externalOffHoldActive !== true
    && device.carCurrentRangeHeld !== true;
}

export function isRestoreLiveEligibleDevice(device: DevicePlanDevice): device is MeteredDevicePlanDevice {
  return !device.waitingForTaskPlan && isEligibleForLivePowerControl(device);
}

/**
 * The storage branch beside `isRestoreLiveEligibleDevice`: a managed home
 * battery PELS holds for the limit (`StorageLeverState` purpose `limit`) and
 * read this cycle, which the lane may hand back, and its hold. Never a load
 * restore candidate: it has no generic command authority. The lane sizes the
 * hand-back on the hold (`planStorageHandBack`).
 */
export function resolveStorageHandBack(
  device: DevicePlanDevice,
  levers: Readonly<Record<string, StorageLeverState>>,
): StorageLeverState | null {
  const lever = levers[device.id];
  if (!device.isBatteryOrSolar || !device.control.managed || lever === undefined) return null;
  if (lever.purpose !== 'limit' || lever.reading.kind !== 'read') return null;
  return lever;
}

/** Every battery the lane may hand back, as restore candidates (`resolveStorageHandBack`). */
export function getStorageHandBackCandidates(
  planDevices: DevicePlanDevice[],
  levers: Readonly<Record<string, StorageLeverState>>,
): RestoreCandidate[] {
  return planDevices.flatMap((device): RestoreCandidate[] => {
    const lever = resolveStorageHandBack(device, levers);
    return lever === null ? [] : [{ kind: 'storage', device, lever }];
  });
}

/** Restore candidates in priority order, most important first. */
export function sortRestoreCandidates(candidates: readonly RestoreCandidate[]): RestoreCandidate[] {
  return candidates.slice().sort((a, b) => {
    const byAdmission = Number(a.device.usesAvailablePower === true) - Number(b.device.usesAvailablePower === true);
    if (byAdmission !== 0) return byAdmission;
    const byPriority = a.device.priority - b.device.priority;
    if (byPriority !== 0) return byPriority;
    // Defensive tiebreak for partial/legacy inputs, shared with shed. Normal
    // active-home plan inputs already carry unique relative ranks.
    return compareDeviceIdAsc(a.device, b.device);
  });
}

type RestoreObservedState = 'off' | 'on' | 'target_only' | 'unknown';

function resolveRestoreObservedState(device: DevicePlanDevice): RestoreObservedState {
  // `currentOn` already folds the stepped-off step for binary+stepped devices,
  // so a capped binary stepper reads 'off' here.
  if (isBinaryPlanDevice(device)) {
    return device.currentOn ? 'on' : 'off';
  }
  // A step-only stepped device (no binary handle — e.g. target-power) carries no
  // `currentOn`, but its on/off is still a real question answered by the STEP
  // axis: parked at the off step ⇒ 'off', at an active step ⇒ 'on'. The step
  // shed/restore lanes drive these devices (`deviceActionProjection` resolves
  // them to `set_step`), so they must stay restore-eligible after a cap — read
  // the step primitives directly, not the `currentState` label.
  if (isSteppedLoadDevice(device)) {
    // Membership, not presence: the step is producer-guaranteed, but the EV
    // target-power substitution can cap it out of the planner profile.
    const step = getSteppedLoadStep(device.steppedLoadProfile, device.selectedStepId);
    if (!step) return 'unknown';
    return isSteppedLoadOffStep(device.steppedLoadProfile, step.id) ? 'off' : 'on';
  }
  return device.currentState === 'not_applicable' ? 'target_only' : 'unknown';
}

/**
 * The device refused PELS's stop and is still on: it was never off, and its
 * draw is in the reading. It waits out the refusal back-off with no stop sent
 * (`isWaitingAfterRefusal`), but it is no start to admit and no device held
 * off: a stepped one keeps moving its step.
 */
function isRunningAfterRefusedStop(device: DevicePlanDevice): boolean {
  return isWaitingAfterRefusal(device) && resolveRestoreObservedState(device) === 'on';
}

export function isOffBinaryRestoreHoldCandidate(device: DevicePlanDevice): device is MeteredDevicePlanDevice {
  // This observed-OFF predicate is only used by shed/shortfall hold lanes: an
  // off device must not be commanded ON while the planner is standing down.
  // It does not classify a restoration; that comes from the previous plan.
  return isRestoreLiveEligibleDevice(device) && resolveRestoreObservedState(device) === 'off';
}

function needsRestoreAdmission(device: DevicePlanDevice, shedDecisions: ShedDecisions): boolean {
  // Admission has already priced an energized relay's possible draw against
  // this cycle's room. Only an observed-off relay needs to apply for a start.
  if (device.usesAvailablePower === true) return resolveRestoreObservedState(device) === 'off';
  // A newly appearing device is admitted from shed posture regardless of its
  // binary observation.
  if (shedDecisions.wasShedOrUnplanned(device.id)) return true;
  // Otherwise only an off device is a start, and it skips admission only when
  // the previous plan kept it with command authority (it drifted off). Left
  // `inactive` (held off, unavailable), kept without authority, or no plan yet:
  // turning it on is a start PELS has not admitted. A running device stays
  // governed by its measured contribution to whole-home headroom.
  return resolveRestoreObservedState(device) === 'off' && !shedDecisions.lastPlannedKeptIds.has(device.id);
}

export function isShedPostureBinaryRestoreCandidate(
  device: DevicePlanDevice,
  shedDecisions: ShedDecisions,
): device is MeteredDevicePlanDevice {
  // The previous plan's shed posture — or the baseline shed posture of a device
  // absent from that plan — moves to keep only through admission. Its observed
  // on/off value does not classify this transition, with one exception: a
  // device still on after refusing PELS's stop is no start to admit.
  if (isRunningAfterRefusedStop(device)) return false;
  return needsRestoreAdmission(device, shedDecisions)
    && isBinaryPlanDevice(device)
    && device.shedAction !== 'set_temperature'
    && isRestoreLiveEligibleDevice(device);
}

export function isShedPostureSteppedRestoreCandidate(
  device: DevicePlanDevice,
  shedDecisions: ShedDecisions,
): device is SteppedPlanDevice & MeteredKind {
  // Planned history classifies the transition; a device missing from that
  // history starts in shed posture. The step observation prices the rung change
  // but does not decide whether admission is needed.
  return needsRestoreAdmission(device, shedDecisions)
    && isSteppedLoadDevice(device)
    && device.shedAction !== 'set_temperature'
    && device.steppedLoadProfile.steps.length > 0
    && isRestoreLiveEligibleDevice(device);
}

export function isSteppedRestoreCandidate(
  device: DevicePlanDevice,
): device is SteppedPlanDevice & MeteredKind {
  if (!isSteppedLoadDevice(device) || device.steppedLoadProfile.steps.length === 0) return false;
  if (!isRestoreLiveEligibleDevice(device)) return false;
  const observedState = resolveRestoreObservedState(device);
  if (observedState === 'off') return true;
  const maximum = resolveHighestPermittedStep(device);
  return observedState === 'on' && maximum !== null
    && isSteppedLoadStepBelow(device, device.selectedStepId, maximum.id);
}

export function isOffSteppedRestoreCandidate(device: DevicePlanDevice): boolean {
  if (!isSteppedLoadDevice(device) || device.steppedLoadProfile.steps.length === 0) return false;
  if (!isRestoreLiveEligibleDevice(device)) return false;
  return resolveRestoreObservedState(device) === 'off';
}

// Active counterpart of `isOffSteppedRestoreCandidate`: a stepped device observed
// ON via the step axis (an active, below-target step). Step-only steppers (no
// binary handle) resolve their on-state from the step too, so a binary-only
// `currentOn` check would drop them — use this at the "active stepped" sites.
export function isActiveSteppedRestoreCandidate(device: DevicePlanDevice): boolean {
  if (!isSteppedLoadDevice(device) || device.steppedLoadProfile.steps.length === 0) return false;
  if (!isRestoreLiveEligibleDevice(device)) return false;
  return resolveRestoreObservedState(device) === 'on';
}

export function isSwapRestoreCandidate(device: DevicePlanDevice): device is MeteredDevicePlanDevice {
  const observedState = resolveRestoreObservedState(device);
  return isEligibleForLivePowerControl(device) && (observedState === 'on' || observedState === 'target_only');
}

export function getOffDevices(
  planDevices: DevicePlanDevice[],
): MeteredDevicePlanDevice[] {
  const filtered = planDevices
    .filter((device): device is MeteredDevicePlanDevice => (
      !isSteppedLoadDevice(device) && isOffBinaryRestoreHoldCandidate(device)
    ));
  return sortByPriorityAsc(filtered);
}

export function getSteppedRestoreCandidates(planDevices: DevicePlanDevice[]): Array<SteppedPlanDevice & MeteredKind> {
  const filtered = planDevices
    .filter((device): device is SteppedPlanDevice & MeteredKind => isSteppedRestoreCandidate(device));
  return sortByPriorityAsc(filtered);
}

export function getRestoreCandidates(
  planDevices: DevicePlanDevice[],
  shedDecisions: ShedDecisions,
): RestoreCandidate[] {
  const candidates: RestoreCandidate[] = [
    ...planDevices
      .filter((device): device is MeteredDevicePlanDevice => (
        !isSteppedLoadDevice(device) && isShedPostureBinaryRestoreCandidate(device, shedDecisions)
      ))
      .map((device) => ({ kind: 'binary' as const, device })),
    ...planDevices
      // Previous shed posture or absence from the prior plan classifies the
      // transition; observed binary state does not. The helper also proves the
      // stepped profile and power axis are available.
      .filter((device): device is SteppedPlanDevice & MeteredKind => (
        isShedPostureSteppedRestoreCandidate(device, shedDecisions)
      ))
      .map((device) => ({ kind: 'stepped' as const, device })),
  ];
  return sortRestoreCandidates(candidates);
}

export function getOnDevices(
  planDevices: DevicePlanDevice[],
  getShedBehavior: (deviceId: string) => ShedBehavior,
  temperatureSetpoints: TemperatureSetpointsByDevice,
): MeteredDevicePlanDevice[] {
  const filtered = planDevices
    .filter((device): device is MeteredDevicePlanDevice => {
      if (!isSwapRestoreCandidate(device)) return false;
      if (isSteppedLoadDevice(device)) {
        return getShedBehavior(device.id).action === 'turn_off' && isBinaryPlanDevice(device);
      }
      return canSwapOutDevice(device, temperatureSetpoints);
    });
  const byPriority = sortByPriorityDesc(filtered);
  return [
    ...byPriority.filter((device) => device.usesAvailablePower === true),
    ...byPriority.filter((device) => device.usesAvailablePower !== true),
  ];
}

/**
 * PELS holds this charger off at the car's own charge limit, and the charger
 * reports only what follows from it: a car that ended its charge, or a session
 * waiting for a start. Neither is what keeps it off, and the charger can move
 * between them and `paused` while nothing changes.
 */
const isStoppedAtCarLimit = (dev: DevicePlanDevice): boolean => (
  dev.chargeTargetHeld?.kind === 'car_limit_reached'
  && (dev.commandabilityReason === EV_BLOCK_REASON_CODES.plugged_in_car_stopped
    || dev.commandabilityReason === EV_BLOCK_REASON_CODES.plugged_in_waiting_for_charger)
);

export function getInactiveReason(dev: DevicePlanDevice): DeviceReason | null {
  // PELS sends a held device no turn-on, so a back-off underneath the hold is
  // not what keeps it off. Any other block, such as an unplugged car, is. The
  // holds are "Leave off until turned on again", the device's own smart task
  // holding it off this hour, and the charge target.
  // Nor does the back-off keep off a device still running after it refused
  // PELS's stop: parking it `inactive` would card it as off and stop its steps.
  const heldOff = dev.externalOffHoldActive === true || dev.deferredHoldActive === true
    || dev.chargeTargetHeld !== undefined;
  if (dev.commandableNow === false && !(heldOff && isWaitingToRetryCommand(dev))
    && !isStoppedAtCarLimit(dev) && !isRunningAfterRefusedStop(dev)) {
    // The wording is derived from the same observed state the decision was made
    // from, at the surface that shows it — nothing carries a reason string.
    return { code: PLAN_REASON_CODES.inactive, detail: resolveCommandabilityDetail(dev) };
  }
  if (dev.externalOffHoldActive === true) return { code: PLAN_REASON_CODES.externalOffHold };
  // "Only PELS starts this device", once the device is actually off. While it is
  // still running the plan must say `shed`, because that is what makes the
  // executor turn it off; once it IS off there is nothing left to do and the
  // honest posture is `inactive` — the device is not being held back from
  // anything, off is its baseline.
  //
  // The producer-resolved flag, NOT the owner's raw policy: a device whose smart
  // task is driving it this hour is not held, and it is precisely a HELD-OFF
  // device the task has to be able to start. Reading the raw enum here pinned
  // every such device `inactive`, and no start intent is ever built for an
  // inactive device — so "it runs when a smart task needs it to" was false for
  // every device the hold had already taken off.
  //
  // This is also the whole of the card treatment. `inactive` resolves to the
  // `Off` state word (`resolvePlanStateKind`), where `shed` resolves to
  // `Limited` and the empty reason string falls through to "Waiting to resume" —
  // a line that would promise the owner PELS intends to bring the device back
  // once power frees up, when only a smart task ever will.
  //
  // A charger's target battery level works the same way, and is checked first:
  // where both hold a charger its reason says what the device needs, where the
  // start policy's says nothing (the posture adoption in `planBuilderSurplus.ts`
  // writes the same precedence for the cycle it is still running).
  //
  // A device whose own smart task holds it off this hour stays shed under the
  // task, so it keeps the task's reason ("Waiting for cheaper hours") once it is
  // off, as it did while it still ran (`resolvePostureHoldReasonAdoption`). The
  // charge target or start policy still holds it, and still decides how it is
  // shed; only the explanation is the task's (owner ruling 2026-09-09: the
  // task's own framing wins over a posture). Prod 2026-11-07: parked `inactive`
  // here, a stepped charger read a bare "Off". Prod 2026-12-14: a car at 68%
  // with an 80% task read "Reached its battery target (40%)".
  if (dev.carCurrentRangeHeld === true) return { code: PLAN_REASON_CODES.carCurrentRangeUnavailable };
  // A car at its own charge limit is the exception: no cheaper hour helps it, so
  // the limit keeps the line during a task too.
  if (dev.deferredHoldActive === true && dev.chargeTargetHeld?.kind !== 'car_limit_reached') return null;
  if (dev.chargeTargetHeld) return buildChargeTargetHoldReason(dev.chargeTargetHeld);
  if (dev.startPolicyHoldActive === true) {
    return { code: PLAN_REASON_CODES.awaitingPelsStart };
  }

  return null;
}

/**
 * The update that parks a device the restore lanes must leave alone as
 * `inactive`, with the reason `getInactiveReason` names; null when it does not
 * apply.
 */
export function resolveInactiveRestoreUpdate(dev: DevicePlanDevice): Partial<DevicePlanDevice> | null {
  const reason = getInactiveReason(dev);
  return reason ? { plannedState: 'inactive', reason } : null;
}

/**
 * Whether limiting a device without steps, the way its shed behaviour limits it
 * (`resolveShedLever`), frees anything: a switch-off always does, and a setpoint
 * limit only while moving to it still releases demand. A thermostat already at
 * its limit frees nothing. Resolved before the planner, because that is a
 * question of which way the device moves demand.
 */
function canSwapOutDevice(
  dev: DevicePlanDevice,
  temperatureSetpoints: TemperatureSetpointsByDevice,
): boolean {
  const lever = resolveShedLever(dev, temperatureSetpoints);
  return lever.kind !== 'setpoint' || lever.releasesDemand;
}

/**
 * Precedence ladder for a device PELS is declining to resume this cycle:
 * startup stabilization → active overshoot (the caller's own reason stands) →
 * shed cooldown → restore cooldown.
 *
 * Exported so the setpoint hold lane (`planReasonsHoldDecisions.ts`) runs THIS
 * ladder instead of re-deriving precedence: `inShedWindow` folds four causes
 * into one boolean (`restore/timing.ts`), three of them timers, and a lane that
 * cannot tell them apart labels a timer hold as a power-ceiling hold. A
 * thermostat at its shed floor and the binary device beside it are held by the
 * same timer and must say so identically.
 *
 * The terminal branch is an unconditional restore cooldown, so callers must only
 * consult the ladder when one of the four causes actually holds.
 *
 * `null` means "still inside the startup window on a device PELS has never
 * controlled" — no hold is PELS's to claim. The binary lane answers that with
 * `NEUTRAL_STARTUP_HOLD_REASON`; an actuating lane keeps its own reason.
 */
export function resolveOffDeviceReason(
  timing: RestoreTiming,
  defaultReason: DeviceReason,
  lastControlledMs?: number,
): DeviceReason | null {
  if (timing.inStartupStabilization) {
    return lastControlledMs === undefined ? null : { code: PLAN_REASON_CODES.startupStabilization };
  }
  if (timing.activeOvershoot) return defaultReason;
  if (timing.inCooldown) return buildShedCooldownReason(timing);
  return {
    code: PLAN_REASON_CODES.cooldownRestore,
    remainingSec: timing.restoreCooldownSeconds,
    ...buildCountdownTiming(timing.restoreCooldownStartedAtMs, timing.restoreCooldownTotalSec),
  };
}
