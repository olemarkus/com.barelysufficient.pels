import type { PlanInputDevice } from '../planTypes';
import type { ChargeTargetHold, HeldChargeTarget } from '../../../packages/planner-types/src/planInputDevice';
import {
  PLAN_REASON_CODES,
  type DeviceReason,
} from '../../../packages/shared-domain/src/planReasonSemantics';

/**
 * Hold for a charger's target battery level: "charge to N% and stop".
 *
 * The same shape as the start-policy hold (`./startPolicyHold.ts`), and read at
 * the same sites, for the same reasons; read that module's notes first. This one
 * records only where it differs.
 *
 * ## What decides the hold
 *
 * The producer resolves the setting, the observed level and the plug state into
 * `PlanInputDevice.chargeTargetHold` (`projectChargeTargetHold`,
 * `lib/planInput/chargeTargetHold.ts`), including the command-authority gate: a
 * charger PELS only watches resolves to `none`. Deferred admission can supply
 * the hold for an active percentage task. The planner consumes the resolved
 * posture.
 *
 * The hold is OFF, not the owner's power-limiting floor: a stepped charger parked
 * at its lowest current keeps charging past the target. The shed-behaviour
 * override in `planDevicesBase` turns it off through {@link isChargeTargetHeldDevice},
 * whatever else sheds it the same cycle.
 *
 * Correction lands at the next meter reading, as for every standing posture: a
 * level that crosses the target is a device observation, and an observation
 * never rebuilds the plan (`lib/plan/planRebuildTrigger.ts`).
 *
 * ## Smart task overrides
 *
 * `PlanInputDevice.chargeTargetHoldLifted` is stamped by deferred admission on a
 * `planned` decision: the task booked this hour and may charge past the target.
 * While queued for replanning, an already-on charger keeps the lift for a
 * reached standing target or car limit only. A wait for a battery level still holds it.
 * `idle` and `inactive` decisions leave the hold in place. An active percentage
 * task supplies its own hold while its battery level is missing or its target
 * has been reached.
 *
 * ## Not capacity pressure
 *
 * Off because its owner set a target, not because the house is short of power:
 * it does not count toward the keep-invariant stepped clamp, is not
 * "recovering", and its reduction stamps no capacity clocks. A held charger is
 * at its target, so it is never starved either: starvation counts only a
 * `below_target` charger that capacity or budget keeps limited.
 *
 * Its three reasons are byte-stable: `chargeTargetReached` carries the owner's
 * target percent and `carLimitReached` the limit the car reports (configuration,
 * which moves only when the owner edits it, and a real transition when it does),
 * `awaitingBatteryLevel` carries nothing.
 *
 * Where both this hold and the start policy hold a charger, this reason wins the
 * card: it says what the device needs, where the start policy's says nothing.
 * Where the charger's own smart task holds it for a cheaper hour, the task's
 * reason wins instead: the car waits for the task, not for this target. A car at
 * its own limit keeps this reason, since no cheaper hour helps it
 * (`getInactiveReason`).
 */
export type ChargeTargetHoldResult = {
  holdIds: Set<string>;
  reasonById: Map<string, DeviceReason>;
};

export function resolveChargeTargetHold(
  devices: readonly PlanInputDevice[],
): ChargeTargetHoldResult {
  const holdIds = new Set<string>();
  const reasonById = new Map<string, DeviceReason>();
  for (const device of devices) {
    const held = resolveHeldChargeTarget(device);
    if (!held) continue;
    holdIds.add(device.id);
    reasonById.set(device.id, buildChargeTargetHoldReason(held));
  }
  return { holdIds, reasonById };
}

/**
 * The charge target holding this device off RIGHT NOW, or `null` when none
 * does. THE single definition: {@link resolveChargeTargetHold},
 * {@link isChargeTargetHeldDevice}, and the `chargeTargetHeld` stamp
 * `buildBasePlanDevice` puts on the plan device for the output-side reader
 * (`getInactiveReason`) all answer from it.
 *
 * Reads no control posture: the producer already resolved a device without
 * standing authority to `none`.
 */
const isHeldChargeTarget = (hold: ChargeTargetHold): hold is HeldChargeTarget => (
  hold.kind === 'target_reached' || hold.kind === 'car_limit_reached' || hold.kind === 'awaiting_level'
);

// Admission derives the lift in the objectives layer. The planner consumes it
// here because the two domains cannot import one another.
export function resolveHeldChargeTarget(device: PlanInputDevice): HeldChargeTarget | null {
  const hold = device.chargeTargetHold;
  if (device.chargeTargetHoldLifted === true) return null;
  return isHeldChargeTarget(hold) ? hold : null;
}

/** Is this device held off by its charge target RIGHT NOW? See {@link resolveHeldChargeTarget}. */
export function isChargeTargetHeldDevice(device: PlanInputDevice): boolean {
  return resolveHeldChargeTarget(device) !== null;
}

/** The per-device reason a held charge target writes. */
export function buildChargeTargetHoldReason(held: HeldChargeTarget): DeviceReason {
  switch (held.kind) {
    case 'target_reached':
      return { code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: held.targetPercent };
    case 'car_limit_reached':
      return { code: PLAN_REASON_CODES.carLimitReached, limitPercent: held.limitPercent };
    case 'awaiting_level':
      return { code: PLAN_REASON_CODES.awaitingBatteryLevel };
    default: return held satisfies never;
  }
}

/** Is this reason one a charge target hold writes? */
function isChargeTargetHoldReason(reason: DeviceReason): boolean {
  return reason.code === PLAN_REASON_CODES.chargeTargetReached
    || reason.code === PLAN_REASON_CODES.carLimitReached
    || reason.code === PLAN_REASON_CODES.awaitingBatteryLevel;
}

/**
 * Is THIS CYCLE's shed of this device its charge target hold, rather than
 * capacity pressure? The twin of `isStartPolicyHoldShed`, with the same "own
 * reason" arm for the silent-meter pass: a fresh capacity reason means real
 * pressure (it counts toward the stepped clamp); no fresh reason, or this hold's
 * own reason, means the hold. Whether it is turned off does not depend on this:
 * a held charger is always turned off (`resolveEffectiveShedBehavior`).
 */
export function isChargeTargetHoldShed(
  device: PlanInputDevice,
  shedReasons: ReadonlyMap<string, DeviceReason>,
): boolean {
  if (!isChargeTargetHeldDevice(device)) return false;
  const reason = shedReasons.get(device.id);
  return reason === undefined || isChargeTargetHoldReason(reason);
}
