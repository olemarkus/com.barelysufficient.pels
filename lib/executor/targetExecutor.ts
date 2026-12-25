import { randomUUID } from 'node:crypto';
import { isReassertHeld } from './contestedReassertHold';
import type { TemperatureCommandPurpose } from '../ports/controlContest';
import type { DeviceLimitChange } from '../ports/deviceLimitEvents';
import type { ExecutableTargetCommand, ExecutableTargetUpdate } from './executablePlan';
import {
  getPendingTargetCommandDecision,
  recordTargetCommandAttempt,
} from './targetCommandRetry';
import type { PendingTargetCommandStatus } from '../ports/pendingTargetCommand';
import { getDebugEmitter, getLogger } from '../logging/logger';
import { runWithContext } from '../logging/alsContext';
import { isHomeyRequestTimeout } from '../utils/errorUtils';
import { resolveHomeyHttpStatusCode } from '../utils/homeyHttpStatusError';
import { isHeldByLifecycleLane, type ExecutorCommandContext } from './executorCommandContext';
import {
  logPendingTargetRetry,
  readObservedTemperature,
  syncPendingTargetCommandAfterActuation,
} from './targetPendingCommand';

const logger = getLogger('executor/target');
/**
 * Command decisions go to the `plan` debug topic: a skip is the executor half of
 * the shed/restore decision the owner already enables that topic to read, so it
 * should not need a second switch. Resolved here rather than through the module
 * logger, whose `.debug` the `info` root discards — which is why every
 * `*_command_skipped` event was absent from production.
 */
const emitExecutorDebug = getDebugEmitter('executor', 'plan');

type TargetCommandDispatchResult =
  | { applied: false; reason: 'skipped' | 'failed' | 'not_requested' }
  | {
    applied: true;
    attemptType: 'send' | 'retry';
    requestedValue: number;
    /** It re-asserted a value the device reported away from (`ControlContestRecording.commandSent`). */
    reasserted: boolean;
  };

type TargetSkipContext = 'plan' | 'shedding' | 'shed_release';
const TARGET_COMMAND_PURPOSE = { plan: 'plan', shedding: 'limit', shed_release: 'task_release' } as const;

type TargetDispatchCommand = ExecutableTargetCommand & { temperaturePurpose: TemperatureCommandPurpose };

function resolveTemperaturePurpose(
  ctx: ExecutorCommandContext, command: ExecutableTargetCommand, skipContext: TargetSkipContext,
): TemperatureCommandPurpose {
  if (skipContext !== 'plan') return TARGET_COMMAND_PURPOSE[skipContext];
  if ('isRestoring' in command && command.isRestoring === true) return 'restore';
  return ctx.owner === 'ordinary' && command.comfortTarget ? 'comfort' : 'plan';
}

const resolveTargetCommandReasonCode = (
  isRestoring: boolean,
  attemptType: 'send' | 'retry',
): 'restore_from_shed' | 'retry_pending_confirmation' | 'plan_update' => {
  if (isRestoring) return 'restore_from_shed';
  if (attemptType === 'retry') return 'retry_pending_confirmation';
  return 'plan_update';
};

const resolveTargetCommandSkipReasonCode = (
  pendingStatus: PendingTargetCommandStatus,
): 'temporarily_unavailable' | 'waiting_for_confirmation' => (
  pendingStatus === 'temporary_unavailable'
    ? 'temporarily_unavailable'
    : 'waiting_for_confirmation'
);

/** Write a plan's shed setpoint; `true` when the write went out. */
export const applyShedTemperaturePlan = async (
  ctx: ExecutorCommandContext,
  command: ExecutableTargetCommand,
  purpose: 'shedding' | 'shed_release' = 'shedding',
): Promise<boolean> => {
  try {
    const result = await dispatchTargetCommand(ctx, command, purpose);
    if (!result.applied) return false;
    logger.info({
      event: 'target_command_applied',
      deviceId: command.deviceId,
      deviceName: command.name,
      target: 'temperature',
      targetValue: result.requestedValue,
      previousValue: command.observedValue ?? null,
      attemptType: result.attemptType,
      reasonCode: 'shedding',
      ...(result.reasserted ? { reassertedLimit: true } : {}),
    });
    // Putting back a limit the device moved away from by itself is not a new
    // limiting action: it must not restart the home's wait after limiting or
    // the restore back-off. A thermostat that reverts every write would
    // otherwise hold every limited device in the home for as long as it keeps
    // doing so.
    const record = result.reasserted || purpose === 'shed_release'
      ? ctx.recordReleaseShedActuation : ctx.recordShedActuation;
    record(command.deviceId, command.name, Date.now());
    return true;
  } catch (error) {
    logger.error({
      event: 'executor_target_error',
      msg: `Failed to set shed temperature for ${command.name} via DeviceTransport`,
      err: error,
    });
    return false;
  }
};

export const applyTargetUpdate = async (
  ctx: ExecutorCommandContext,
  update: ExecutableTargetUpdate,
  forceAgainstReleasedOpposing = false,
  purpose: 'plan' | 'shed_release' = 'plan',
): Promise<boolean> => {
  try {
    const result = await dispatchTargetCommand(ctx, update, purpose, forceAgainstReleasedOpposing);
    if (!result.applied) return false;
    logger.info({
      event: 'target_command_applied',
      deviceId: update.deviceId,
      deviceName: update.name,
      target: 'temperature',
      targetValue: result.requestedValue,
      previousValue: update.observedValue ?? null,
      attemptType: result.attemptType,
      reasonCode: resolveTargetCommandReasonCode(update.isRestoring, result.attemptType),
      operatingMode: ctx.modes.getOperatingMode(),
    });

    if (update.isRestoring) {
      const now = Date.now();
      ctx.recordRestoreActuation(update.deviceId, update.name, now);
      ctx.recordActivationAttemptStarted(update.deviceId, update.name, now);
    }
    return true;
  } catch (error) {
    logger.error({
      event: 'executor_target_error',
      msg: `Failed to set temperature for ${update.name} via DeviceTransport`,
      err: error,
    });
    return false;
  }
};

export const dispatchTargetCommand = async (
  ctx: ExecutorCommandContext,
  command: ExecutableTargetCommand,
  skipContext: TargetSkipContext,
  forceAgainstReleasedOpposing = false,
): Promise<TargetCommandDispatchResult> => {
  const { deviceId } = command;
  const desired = ctx.actuator.resolveTemperatureTarget(deviceId, command.desired);
  if (ctx.requiresExactTemperatureTarget && desired !== command.desired) {
    return { applied: false, reason: 'not_requested' };
  }
  const resolved: TargetDispatchCommand = {
    ...command, desired, temperaturePurpose: resolveTemperaturePurpose(ctx, command, skipContext),
  };
  const latestObservedValue = readObservedTemperature(ctx, deviceId);
  const preflightResult = handleTargetCommandPreflight(
    ctx, resolved, latestObservedValue, skipContext, forceAgainstReleasedOpposing,
  );
  if (preflightResult.type === 'skip') return preflightResult.result;
  if (isHeldByLifecycleLane(ctx, deviceId)) {
    return { applied: false, reason: 'skipped' };
  }
  if (!ctx.targetCommandClaim.acquire(
    deviceId,
    ctx.owner,
    resolved.desired,
    ctx.onTargetCommandClaimReleased,
  )) {
    return { applied: false, reason: 'skipped' };
  }
  let result: TargetCommandDispatchResult = { applied: false, reason: 'failed' };
  try {
    result = await executeTargetCommandDispatch(
      ctx, resolved, latestObservedValue, skipContext, preflightResult.decisionType,
    );
    return result;
  } finally {
    ctx.targetCommandClaim.release(
      deviceId,
      ctx.owner,
      resolved.desired,
      result.applied,
    );
  }
};

const handleTargetCommandPreflight = (
  ctx: ExecutorCommandContext,
  command: TargetDispatchCommand,
  latestObservedValue: unknown,
  skipContext: TargetSkipContext,
  forceAgainstReleasedOpposing: boolean,
): { type: 'skip'; result: TargetCommandDispatchResult } | { type: 'proceed'; decisionType: 'send' | 'retry' } => {
  const { deviceId, name, desired } = command;
  if (!forceAgainstReleasedOpposing && Object.is(latestObservedValue, desired)) {
    emitExecutorDebug({
      event: 'target_command_skipped',
      reasonCode: 'already_matched',
      deviceId,
      deviceName: name,
      target: 'temperature',
      desired,
      observedValue: latestObservedValue ?? null,
      skipContext,
    });
    emitExecutorDebug({
      event: 'executor_target_log_debug',
      msg: `Capacity: skip temperature for ${name}, already ${desired}°C in current snapshot`,
    });
    return { type: 'skip', result: { applied: false, reason: 'skipped' } };
  }
  if (isReassertHeld(ctx, { id: deviceId, name }, 'temperature', desired, command.temperaturePurpose)) {
    return { type: 'skip', result: { applied: false, reason: 'skipped' } };
  }
  // The lifecycle lane's own claim on this command suppresses an ordinary
  // write; the lifecycle lane never stands down to itself.
  const lifecycleOwnedPending = ctx.owner === 'ordinary'
    ? ctx.lifecycleFallback.getOwnedTargetPending(deviceId)
    : undefined;
  if (lifecycleOwnedPending?.desired === desired) {
    emitExecutorDebug({
      event: 'target_command_skipped',
      reasonCode: 'lifecycle_owned',
      deviceId,
      deviceName: name,
      target: 'temperature',
      desired,
      retryCount: lifecycleOwnedPending.retryCount,
      skipContext,
    });
    return { type: 'skip', result: { applied: false, reason: 'skipped' } };
  }
  const nowMs = Date.now();
  // Retry suppression is now unconditional. The reconcile lane used to bypass it
  // (a re-assert had no pending-command bookkeeping of its own), which is half of
  // how a re-assert could outrun the planner in inc_26449fb9.
  const decision = getPendingTargetCommandDecision(ctx.targetCommands, deviceId, desired, nowMs);
  if (decision.type !== 'skip') {
    return { type: 'proceed', decisionType: decision.type };
  }
  const remainingSec = Math.max(1, Math.ceil(decision.remainingMs / 1000));
  emitExecutorDebug({
    event: 'target_command_skipped',
    reasonCode: resolveTargetCommandSkipReasonCode(decision.pending.status),
    deviceId,
    deviceName: name,
    target: 'temperature',
    desired,
    retryCount: decision.pending.retryCount,
    remainingMs: decision.remainingMs,
    skipContext,
  });
  if (decision.pending.status === 'temporary_unavailable') {
    emitExecutorDebug({
      event: 'executor_target_log_debug',
      msg: `Capacity: skip temperature for ${name}, device temporarily unavailable `
        + `for ${remainingSec}s before retry (${skipContext})`,
    });
  } else {
    emitExecutorDebug({
      event: 'executor_target_log_debug',
      msg: `Capacity: skip temperature for ${name}, waiting ${remainingSec}s `
        + `for ${desired}°C confirmation (${skipContext})`,
    });
  }
  return { type: 'skip', result: { applied: false, reason: 'skipped' } };
};

const resolveTargetDeviceLimitChange = (
  ctx: ExecutorCommandContext,
  command: ExecutableTargetCommand,
  skipContext: TargetSkipContext,
  temperatureC: number,
): DeviceLimitChange | undefined => {
  if (ctx.owner !== 'ordinary' || !ctx.recordDeviceLimitChange) return undefined;
  if (skipContext === 'shedding' && ctx.deviceLimit) {
    return { kind: 'limited', ...ctx.deviceLimit, action: 'temperature_setback', temperatureC };
  }
  if (!ctx.deviceLimit && 'isRestoring' in command && command.isRestoring === true) return { kind: 'resumed' };
  return undefined;
};

const executeTargetCommandDispatch = async (
  ctx: ExecutorCommandContext,
  command: TargetDispatchCommand,
  latestObservedValue: unknown,
  skipContext: TargetSkipContext,
  decisionType: 'send' | 'retry',
): Promise<TargetCommandDispatchResult> => {
  const { deviceId, name, desired, observedValue } = command;
  const nowMs = Date.now();
  const targetCommandId = randomUUID();
  try {
    const outcome = await runWithContext({ targetCommandId }, () => ctx.actuator.apply({
      kind: 'target',
      deviceId,
      target: 'temperature',
      purpose: TARGET_COMMAND_PURPOSE[skipContext],
      value: desired,
    }));
    if (!outcome.requested) return { applied: false, reason: 'not_requested' };
    if (outcome.kind !== 'target') {
      throw new Error(`Target actuator returned ${outcome.kind} outcome for ${deviceId}`);
    }
    if (!ctx.isAuthorityCurrent()) {
      return { applied: false, reason: 'skipped' };
    }
    const requestedValue = outcome.requestedTargetValue;
    const pending = recordTargetCommandAttempt(
      ctx.targetCommands, deviceId, requestedValue, nowMs, 'waiting_confirmation', latestObservedValue ?? observedValue,
      resolveTargetDeviceLimitChange(ctx, command, skipContext, requestedValue),
    );
    const reasserted = ctx.execution.controlContests.commandSent({
      homeId: ctx.homeId,
      deviceId,
      deviceName: name,
      setting: 'temperature',
      value: requestedValue,
      atMs: nowMs,
      temperaturePurpose: command.temperaturePurpose,
    });
    const {
      latestObservedValueAfterActuation,
      pendingStillExists,
    } = await syncPendingTargetCommandAfterActuation(ctx, { ...command, desired: requestedValue });
    const retryDelaySec = Math.max(1, Math.ceil((pending.nextRetryAtMs - nowMs) / 1000));
    if (
      decisionType === 'retry'
      && pendingStillExists
      && !Object.is(latestObservedValueAfterActuation, requestedValue)
    ) {
      logPendingTargetRetry(name, pending, retryDelaySec);
    } else if (pendingStillExists) {
      emitExecutorDebug({
        event: 'executor_target_log_debug',
        msg: `Capacity: awaiting temperature confirmation for ${name} at ${requestedValue}°C `
          + `(next retry in ${retryDelaySec}s)`,
      });
    }
    return { applied: true, attemptType: decisionType, requestedValue, reasserted };
  } catch (error) {
    const failedPending = recordTargetCommandAttempt(
      ctx.targetCommands, deviceId, desired, nowMs, 'temporary_unavailable', latestObservedValue ?? observedValue,
      isHomeyRequestTimeout(error) ? resolveTargetDeviceLimitChange(ctx, command, skipContext, desired) : undefined,
    );
    const details = {
      targetCommandId, deviceId, deviceName: name, target: 'temperature', desired, skipContext,
    };
    if (isHomeyRequestTimeout(error)) {
      logger.warn({
        event: 'target_command_outcome_unknown',
        reasonCode: 'control_request_timed_out',
        ...details,
        nextRetryAtMs: failedPending.nextRetryAtMs,
        err: error,
      });
      return { applied: false, reason: 'failed' };
    }
    const statusCode = resolveHomeyHttpStatusCode(error);
    const retryDelaySec = Math.max(1, Math.ceil((failedPending.nextRetryAtMs - nowMs) / 1000));
    logger.error({
      event: 'target_command_failed',
      reasonCode: statusCode === undefined ? 'device_manager_write_failed' : 'control_request_rejected',
      ...details,
      statusCode,
    });
    logger.info({
      event: 'executor_target_log',
      msg: `Failed to set temperature for ${name}; treating device as temporarily unavailable `
        + `for ${retryDelaySec}s before retry`,
    });
    logger.error({
      event: 'executor_target_error',
      msg: `Failed to set temperature for ${name} via DeviceTransport`,
      targetCommandId,
      err: error,
    });
    return { applied: false, reason: 'failed' };
  }
};
