import {
  type BinaryControlOutcome,
  decideAndDispatchBinaryControl,
} from './binaryControlDispatch';
import type { DeviceLimitChange } from '../ports/deviceLimitEvents';
import type { BinaryControlDecision, BinaryControlDecisionSnapshot } from './binaryControlPreflight';
import { getDebugEmitter } from '../logging/logger';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { isHeldByLifecycleLane, type ExecutorCommandContext } from './executorCommandContext';
import { isReassertHeld } from './contestedReassertHold';

/**
 * Command decisions go to the `plan` debug topic: a skip is the executor half of
 * the shed/restore decision the owner already enables that topic to read, so it
 * should not need a second switch. Resolved here rather than through the module
 * logger, whose `.debug` the `info` root discards — which is why every
 * `*_command_skipped` event was absent from production.
 */
const emitExecutorDebug = getDebugEmitter('executor', 'plan');

/**
 * "Leave off until turned on again" restore carve-out. A device the user turned
 * off outside PELS must never be commanded back ON: not by a plan built before
 * the hold existed, not by the capacity-control-off force-ON lane, and not by a
 * smart task's deferred restore.
 *
 * Reads the plan-less-safe flat getter on engine state, never the plan device,
 * so a cold/absent/stale plan cannot bypass it. That getter applies the SAME
 * resolution as the producer (hold AND still observed off), so this can never
 * refuse a resume the planner thinks is fine. It is persistence-backed, so the
 * guard also holds across a restart.
 *
 * Deliberately does NOT clear the shed bookkeeping: the device is off because
 * the user turned it off, and nothing PELS recorded about it is released by that.
 */
export const skipRestoreForExternalOffHold = (
  ctx: Pick<ExecutorCommandContext, 'feedback'>,
  deviceId: string,
  name: string,
): boolean => {
  if (!ctx.feedback.isExternalOffHeld(deviceId)) return false;
  emitExecutorDebug({
    event: 'restore_command_skipped',
    reasonCode: PLAN_REASON_CODES.externalOffHold,
    deviceId,
    deviceName: name,
  });
  return true;
};

/** One binary command through the lane's claim: the command it asks for, and the read it judges by. */
export const runBinaryControl = async (
  ctx: ExecutorCommandContext,
  command: BinaryControlDecision,
  snapshot: BinaryControlDecisionSnapshot | undefined,
  forceAgainstReleasedOpposing = false,
): Promise<BinaryControlOutcome> => {
  const { deviceId, desired } = command;
  // A turn-on waits on one back-off, the planner's failed-start back-off
  // (`lib/plan/admission/binaryCommandReachability.ts`), which withholds it
  // from the plan. Only a turn-off waits here for a device that reported back on.
  if (isHeldByLifecycleLane(ctx, deviceId)
    || (!desired && isReassertHeld(ctx, { id: deviceId, name: command.name }, 'on_off', desired))) {
    return { applied: false };
  }
  if (!ctx.binaryCommandClaim.acquire(
    deviceId,
    ctx.owner,
    desired,
    ctx.onBinaryCommandClaimReleased,
  )) {
    return { applied: false };
  }
  let outcome: BinaryControlOutcome = { applied: false };
  try {
    const atMs = Date.now();
    const deviceLimitChange = resolveBinaryLimitChange(ctx, command);
    outcome = await decideAndDispatchBinaryControl(
      ctx, { ...command, deviceLimitChange }, snapshot, forceAgainstReleasedOpposing,
    );
    if (outcome.applied || outcome.issued) {
      ctx.execution.controlContests.commandSent({
        homeId: ctx.homeId, deviceId, deviceName: command.name, setting: 'on_off', value: desired, atMs,
      });
    }
    return outcome;
  } finally {
    ctx.binaryCommandClaim.release(deviceId, ctx.owner, desired, outcome.applied);
  }
};

function resolveBinaryLimitChange(
  ctx: ExecutorCommandContext,
  command: BinaryControlDecision,
): DeviceLimitChange | undefined {
  if (ctx.owner !== 'ordinary' || command.lifecycleRelease || command.relayReleaseRepeat
    || command.logContext === 'capacity_control_off') {
    return undefined;
  }
  if (ctx.deviceLimit) {
    return command.desired ? undefined : { kind: 'limited', ...ctx.deviceLimit, action: 'turned_off' };
  }
  return command.desired ? { kind: 'resumed' } : undefined;
}
