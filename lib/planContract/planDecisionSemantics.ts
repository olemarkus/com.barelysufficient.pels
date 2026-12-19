import {
  PLAN_REASON_CODES,
  type DeviceReason,
} from '../../packages/shared-domain/src/planReasonSemantics';
import type { DeviceDiagnosticsStarvationCountingCause } from '../../packages/contracts/src/deviceDiagnosticsTypes';
import {
  PLAN_REASON_CODE_DESCRIPTORS,
  PLAN_REASON_CODES_BY_CLASS,
  type PlanStarvationPauseReason,
} from './planReasonCodeDescriptors';

export type PlanStarvationSuppressionSemantics =
  | { state: 'none'; countingCause: null; pauseReason: null }
  | { state: 'paused'; countingCause: null; pauseReason: PlanStarvationPauseReason }
  | { state: 'counting'; countingCause: DeviceDiagnosticsStarvationCountingCause; pauseReason: null };

/** The device's own smart task holds it: waiting for cheaper hours, or done until its ready-by time. */
export const isSmartTaskHoldReason = (reason: DeviceReason): boolean => (
  PLAN_REASON_CODES_BY_CLASS.smartTaskHold.has(reason.code)
);

/** The planner declined to resume this device this cycle; it did not decide to switch anything off. */
export const isRestoreAdmissionHoldReason = (reason: DeviceReason): boolean => (
  PLAN_REASON_CODES_BY_CLASS.restoreAdmissionHold.has(reason.code)
);

// Reasons under which a producer-resolved deferred-objective resume (binary_restore)
// must NOT fire: the capacity planner has independently decided this device should
// stay off this cycle (capacity pressure, cooldowns, restore throttling/pending, the
// shed invariant, startup stabilization, waiting on other devices). The deferred-
// release producer reads this so a smart task claims power only when the planner
// agrees — it never overrides capacity/cooldown. Why the budget holds are
// absent is on `dailyBudget`'s record.
export const isDeferredRestoreBlockedReason = (reason: DeviceReason): boolean => (
  PLAN_REASON_CODES_BY_CLASS.blocksDeferredRestore.has(reason.code)
);

// A swap is pending against this device but the swap target is not yet known
// (`targetName === null`) — actuation must hold until the target resolves. Shared
// reason classifier (the deferred-release producer and the executor both gate on it).
export const isSwapTargetPendingReason = (reason: DeviceReason | undefined): boolean => (
  reason?.code === PLAN_REASON_CODES.swapPending && reason.targetName === null
);

export const allowsSteppedLoadKeepInvariantRestore = (reason: DeviceReason): boolean => (
  PLAN_REASON_CODES_BY_CLASS.allowsSteppedKeepInvariantRestore.has(reason.code)
);

export const isCooldownBlockedReason = (reason: DeviceReason): boolean => (
  PLAN_REASON_CODES_BY_CLASS.cooldownBlock.has(reason.code)
);

export const isActivationPenaltyBlockedReason = (reason: DeviceReason): boolean => (
  reason.code === PLAN_REASON_CODES.activationBackoff
);

export const isShedInvariantBlockedReason = (reason: DeviceReason): boolean => (
  reason.code === PLAN_REASON_CODES.shedInvariant
);

/**
 * Classify one planner reason for the starvation clock — the clock behind the "Held back"
 * badge and the "Let it run now" rescue.
 *
 * The rule (owner ruling, 2026-08-08; design-of-record `notes/starvation/README.md`):
 * **the clock runs whenever PELS has turned the device off.** If PELS is the reason the
 * device is down, the time counts — a cooldown, a retry backoff, a queued restore and a
 * startup reservation are all PELS keeping it off, and none of them is a break in the hold
 * from where the owner stands. If the OWNER or the DEVICE is the reason, the clock pauses.
 *
 * Each code's `starvation` facet (`PLAN_REASON_CODE_DESCRIPTORS`) holds the whole decision, a
 * pure reason-code lookup: no planner state, no timing, no device shape.
 */
export function resolveStarvationSuppressionSemantics(reason: DeviceReason): PlanStarvationSuppressionSemantics {
  // A code outside the table (a diagnostics read of an unknown reason) has no starvation rule.
  const descriptors: Partial<typeof PLAN_REASON_CODE_DESCRIPTORS> = PLAN_REASON_CODE_DESCRIPTORS;
  const starvation = descriptors[reason.code]?.starvation ?? 'none';
  if (starvation === 'none') return { state: 'none', countingCause: null, pauseReason: null };
  if ('paused' in starvation) return { state: 'paused', countingCause: null, pauseReason: starvation.paused };
  return { state: 'counting', countingCause: starvation.counting, pauseReason: null };
}
