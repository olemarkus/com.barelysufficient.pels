import type { PlanInputDevice } from '../planTypes';
import {
  PLAN_REASON_CODES,
  type DeviceReason,
} from '../../../packages/shared-domain/src/planReasonSemantics';
import { resolveCarCurrentRangeHold } from './carCurrentRangeHold';
import { resolveChargeTargetHold } from './chargeTargetHold';
import { resolveStartPolicyHold } from './startPolicyHold';
import type { SurplusHoldResult } from './surplusHold';

/** The devices the standing postures hold off this build, and why each is held. */
export type StandingHolds = {
  holdIds: Set<string>;
  reasonById: Map<string, DeviceReason>;
};

/**
 * Which standing postures hold a device off, and which of them names it. Every
 * build asks here: measured, silent meter and price-only. A posture is the
 * owner's choice and not capacity pressure, so a missing meter or a home
 * without one does not change what it decides.
 *
 * The surplus hold is handed in because each build resolves its own surplus:
 * measured export, none without a reading, an estimate without a meter. The
 * other three read only the device.
 *
 * Reasons are written in rising precedence, so the card names the posture that
 * actually holds the device:
 *
 * - The start policy over solar surplus. "Only PELS starts this device" means a
 *   smart task and nothing else, so surplus arriving does not start it (owner
 *   ruling 2026-09-10), and "Waiting for solar surplus" would send the owner to
 *   tune an export threshold that cannot release it.
 * - The charge target over both: where it holds a charger it keeps it off
 *   whatever surplus or the start policy do.
 * - An unusable car current range last: no task lifts it
 *   ({@link standingReasonOutranksTask}).
 *
 * `startPolicyHoldLifted` and `chargeTargetHoldLifted` ride each device, so a
 * task that books the hour is already accounted for here.
 */
export function resolveStandingHolds(
  devices: readonly PlanInputDevice[],
  surplusHold: SurplusHoldResult,
): StandingHolds {
  const startPolicy = resolveStartPolicyHold(devices);
  const chargeTarget = resolveChargeTargetHold(devices);
  const carCurrentRange = resolveCarCurrentRangeHold(devices);
  return {
    holdIds: new Set([
      ...surplusHold.holdIds, ...startPolicy.holdIds, ...chargeTarget.holdIds, ...carCurrentRange.holdIds,
    ]),
    reasonById: new Map([
      ...surplusHold.reasonById, ...startPolicy.reasonById, ...chargeTarget.reasonById,
      ...carCurrentRange.reasonById,
    ]),
  };
}

/**
 * A smart task's own hold cause names its device over a standing posture: the
 * task deferring to a cheaper hour, or waiting on a precondition, is the fact
 * the owner can act on (owner ruling 2026-09-09). The exceptions are a
 * car current range the charger cannot serve, which no task lifts, and a car at
 * its own charge limit, which no cheaper hour helps.
 */
export const standingReasonOutranksTask = (reason: DeviceReason): boolean => (
  reason.code === PLAN_REASON_CODES.carCurrentRangeUnavailable || reason.code === PLAN_REASON_CODES.carLimitReached
);
