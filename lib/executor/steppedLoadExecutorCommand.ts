import {
  getSteppedLoadStep, isSteppedLoadOffStep, isSteppedLoadStepOff,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import { isBinaryOnOrUnknown } from '../../packages/shared-domain/src/binaryControlState';
import type { ExecutorDeviceRead } from './executorDeviceRead';
import { isReassertHeld } from './contestedReassertHold';
import type { SteppedLoadStep } from '../../packages/contracts/src/types';
import { isRequestedStepMaterialized } from './steppedLoadActuation';
import type {
  ExecutableSteppedLoadCommandSession,
  ExecutableSteppedLoadDevice,
  ExecutableSteppedLoadIntent,
  ExecutableSteppedLoadTransition,
} from './executablePlan';
import { matchesNativeStepRejection, resolveCommandPreviousStepId } from './executablePlan';
import { resolveSteppedLoadCommandRetryDelayMs } from './steppedCommandState';
import {
  PELS_TARGET_STEP_CAPABILITY_ID,
} from '../../packages/shared-domain/src/steppedLoadSyntheticCapabilities';
import type { SteppedDeviceLimitChange } from '../ports/deviceLimitEvents';
import type { SteppedLoadStepRequestTransport } from '../ports/steppedLoadWrite';
import type { ActuatorOutcome } from '../actuator/deviceCommand';
import { getDebugEmitter, getLogger } from '../logging/logger';
import { isHeldByLifecycleLane, type ExecutorCommandContext } from './executorCommandContext';

const logger = getLogger('executor/stepped-load');
/**
 * Command decisions go to the `plan` debug topic: a skip is the executor half of
 * the shed/restore decision the owner already enables that topic to read, so it
 * should not need a second switch. Resolved here rather than through the module
 * logger, whose `.debug` the `info` root discards — which is why every
 * `*_command_skipped` event was absent from production.
 */
const emitExecutorDebug = getDebugEmitter('executor', 'plan');

/** Exact telemetry can prove a descent even when the new command ladder excludes its rung. */
export const isReportedStepDescent = (
  intent: ExecutableSteppedLoadIntent,
  live: ExecutorDeviceRead | undefined,
  desiredStep: SteppedLoadStep,
): boolean => {
  const profile = intent.steppedLoadProfile;
  const sharedLevel = intent.controlAdapter?.chargingInstallation?.mainId === intent.id;
  if (!live || (!sharedLevel && !isBinaryOnOrUnknown(live)) || live.reportedStepId === undefined
    || isSteppedLoadOffStep(profile, live.reportedStepId)) return false;
  const reportedPowerW = getSteppedLoadStep(profile, live.reportedStepId)?.planningPowerW ?? live.reportedStepPowerW;
  return reportedPowerW !== undefined && desiredStep.planningPowerW < reportedPowerW;
};

const isDiscretionaryStep = (action: ExecutableSteppedLoadDevice, step: SteppedLoadStep): boolean => {
  const { intent, current } = action;
  const transition = intent.transition?.effectiveTransition;
  if (isSteppedLoadStepOff(step) || intent.stepDirection === 'down_only'
    || transition === 'initialize_unknown_step_at_low') return false;
  if (intent.plannedShedTarget?.kind === 'step') {
    // The same planned rung can be an increase if the device has since dropped lower.
    return current.stepForShed !== undefined && step.planningPowerW > current.stepForShed.planningPowerW;
  }
  return intent.plannedShedTarget === undefined && transition !== 'step_down_while_on';
};

export const shouldWaitForStepRetry = (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice,
  step: SteppedLoadStep,
): boolean => {
  const { intent, current } = action;
  const discretionary = isDiscretionaryStep(action, step);
  // A rejected request leaves no command in flight. A fresh decision to
  // lower the device can try again when the current step supports the descent.
  // Off and down-only already have explicit direction. Flow initialization stays paced.
  const reducesLoad = isSteppedLoadStepOff(step) || intent.stepDirection === 'down_only'
    || (!discretionary && current.stepForShed !== undefined
      && step.planningPowerW < current.stepForShed.planningPowerW);
  if (reducesLoad && intent.transition?.effectiveTransition !== 'initialize_unknown_step_at_low') return false;
  const session = ctx.getSteppedLoadCommandSession(intent.id);
  const now = Date.now();
  // Native refusals pace only discretionary increases. A newer report or a narrowed
  // command ladder can make the same request a reduction, even on a planned step-up.
  const rejection = session.rejectedStepCommands;
  if (discretionary && rejection && matchesNativeStepRejection(rejection, ctx.homeId, step)) {
    const nextRetryAtMs = rejection.lastAttemptMs + resolveSteppedLoadCommandRetryDelayMs(rejection.count - 1);
    if (now < nextRetryAtMs && !isReportedStepDescent(intent, ctx.readDevice(intent.id), step)) {
      logSteppedLoadCommandSkip(intent, 'native_rejection_backoff',
        'Capacity: skip step while the device refusal is backed off',
        { desiredStepId: step.id, nextRetryAtMs, rejectionCount: rejection.count });
      return true;
    }
  }
  return shouldWaitForFlowStep(intent, step, session, discretionary, now);
};

const shouldWaitForFlowStep = (
  intent: ExecutableSteppedLoadIntent, step: SteppedLoadStep, session: ExecutableSteppedLoadCommandSession,
  discretionary: boolean, now: number,
): boolean => {
  const { flowStepRetryAtMs: discretionaryRetryAtMs, rejectedFlowStepRetry } = session;
  const flowStepRetryAtMs = Math.max(
    rejectedFlowStepRetry?.stepId === step.id ? rejectedFlowStepRetry.retryAtMs : now,
    (discretionary ? discretionaryRetryAtMs : undefined) ?? now,
  );
  if (now >= flowStepRetryAtMs) return false;
  logSteppedLoadCommandSkip(intent, 'flow_feedback_backoff',
    'Capacity: skip step while the Flow retry is backed off',
    { desiredStepId: step.id, nextRetryAtMs: flowStepRetryAtMs });
  return true;
};

export const isSteppedLoadStepCommandRedundant = (
  action: ExecutableSteppedLoadDevice,
  commandStepId: string,
): boolean => {
  const { transition } = action.intent;
  const needsStepPreparation = transition?.transitionPhase === 'step_preparation'
    && action.intent.desired.stepId === commandStepId;
  const restoreStepNeedsMaterialization = transition?.effectiveTransition === 'restore_from_off_at_low'
    && !isRequestedStepMaterialized(action.stepActuation);
  return commandStepId === action.current.stepId
    && !needsStepPreparation
    && !restoreStepNeedsMaterialization;
};

export const maybeLogSteppedLoadCommandPendingSkip = (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice,
  commandStepId: string,
): boolean => {
  const { intent } = action;
  const sameDesiredStepPendingState = action.matchingCommandAttempt;
  if (sameDesiredStepPendingState?.status === 'awaiting_confirmation') {
    logSteppedLoadCommandSkip(
      intent,
      'waiting_for_confirmation',
      `Capacity: skip stepped-load command for ${intent.name}, awaiting confirmation of ${commandStepId}`,
      { desiredStepId: commandStepId, plannedDesiredStepId: intent.desired.plannedStepId ?? null },
    );
    return true;
  }
  if (sameDesiredStepPendingState?.status === 'retry_backoff') {
    const { command } = ctx.getSteppedLoadCommandSession(intent.id);
    logSteppedLoadCommandSkip(
      intent,
      'retry_backoff',
      `Capacity: skip stepped-load command for ${intent.name}, retry backoff for ${commandStepId} remains active`,
      {
        desiredStepId: commandStepId,
        nextRetryAtMs: command?.nextRetryAtMs ?? null,
        retryCount: command?.retryCount ?? 0,
      },
    );
    return true;
  }
  return false;
};

export const logSteppedLoadCommandSkip = (
  intent: ExecutableSteppedLoadIntent,
  reasonCode:
    | 'missing_step'
    | 'waiting_for_confirmation'
    | 'retry_backoff'
    | 'flow_feedback_backoff'
    | 'native_rejection_backoff'
    | 'command_unavailable'
    | 'previous_command_in_flight'
    | 'not_below_reported_step',
  logMessage: string,
  fields: Record<string, unknown>,
): false => {
  emitExecutorDebug({
    event: 'stepped_load_command_skipped',
    reasonCode,
    deviceId: intent.id,
    deviceName: intent.name,
    targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
    logContext: 'capacity',
    ...fields,
  });
  emitExecutorDebug({ event: 'executor_stepped_log_debug', msg: logMessage });
  return false;
};

/**
 * How a step command is issued and accounted. `force` bypasses the redundant-step
 * and pending-command dampening: the post-activation reassertion uses it for a
 * step that already reads as reached, and a lifecycle release uses it after an
 * accepted opposing claim released.
 */
export type SteppedCommandOptions = {
  recordPlanActuation?: boolean;
  force?: boolean;
  preserveMaterializedConfirmation?: boolean;
  commandPurpose?: 'post_activation_step';
};

type AcceptedStep = Extract<ActuatorOutcome, { kind: 'step'; acknowledged: true }>;
type UnacknowledgedStep = Extract<ActuatorOutcome, { kind: 'step'; acknowledged: false }>;

const markAcceptedSteppedLoadCommand = (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice,
  desiredStep: SteppedLoadStep,
  now: number,
  options: SteppedCommandOptions,
  deviceLimitChange: SteppedDeviceLimitChange | undefined,
  receipt: AcceptedStep['currentActionReceipt'],
): void => {
  if (
    options.preserveMaterializedConfirmation === true
    && isRequestedStepMaterialized(action.stepActuation)
  ) return;
  if (action.intent.transition?.effectiveTransition === 'initialize_unknown_step_at_low'
    && action.intent.controlAdapter?.activationOrder !== 'current_before_start') {
    ctx.markSteppedLoadDesiredStepIssued({
      deviceId: action.intent.id,
      desiredStepId: desiredStep.id,
      issuedAtMs: now,
      confirmationPolicy: 'assume_applied',
    });
    return;
  }
  ctx.markSteppedLoadDesiredStepIssued({
    deviceId: action.intent.id,
    desiredStepId: desiredStep.id,
    previousStepId: resolveCommandPreviousStepId(action),
    issuedAtMs: now,
    ...(deviceLimitChange === undefined ? {} : { deviceLimitChange }),
    ...(receipt ? { currentActionReceipt: receipt } : {}),
  });
};

const resolveCommandPurpose = (
  transition: ExecutableSteppedLoadTransition | null | undefined,
  override?: 'post_activation_step',
): 'step_initialization' | 'step_preparation' | 'step_adjustment' | 'post_activation_step' => {
  if (override) return override;
  if (transition?.stepPreparationPurpose === 'initialize_unknown_step') {
    return 'step_initialization';
  }
  if (transition?.stepPreparationPurpose) return 'step_preparation';
  return 'step_adjustment';
};

const logAcceptedSteppedLoadCommand = (
  action: ExecutableSteppedLoadDevice,
  desiredStep: SteppedLoadStep,
  options: SteppedCommandOptions,
  commandTransport: SteppedLoadStepRequestTransport,
): void => {
  const { transition } = action.intent;
  const previousStepId = resolveCommandPreviousStepId(action);
  const commandPurpose = resolveCommandPurpose(transition, options.commandPurpose);
  const postActivation = commandPurpose === 'post_activation_step';
  const transitionFields = transition ? {
    plannedDesiredStepId: action.intent.desired.plannedStepId ?? desiredStep.id,
    commandPurpose,
    stepPreparationPurpose: postActivation ? null : (transition.stepPreparationPurpose ?? null),
    effectiveTransition: transition.effectiveTransition,
    binaryTarget: transition.binaryTarget ?? null,
    transitionPhase: postActivation ? 'post_activation' : transition.transitionPhase,
  } : {
    plannedDesiredStepId: desiredStep.id,
    commandPurpose: 'step_adjustment',
    stepPreparationPurpose: null,
    effectiveTransition: 'steady',
    binaryTarget: null,
    transitionPhase: 'settled',
  };
  logger.info({
    event: 'stepped_load_command_requested',
    deviceId: action.intent.id,
    deviceName: action.intent.name,
    targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
    previousStepId: previousStepId ?? null,
    desiredStepId: desiredStep.id,
    planningPowerW: desiredStep.planningPowerW,
    ...transitionFields,
    commandTransport,
  });
};

type SteppedLoadPlanActuation = 'limited' | 'resumed';

const resolveSteppedLoadPlanActuation = (
  action: ExecutableSteppedLoadDevice,
  desiredStepId: string,
  options: SteppedCommandOptions,
): SteppedLoadPlanActuation | undefined => {
  if (options.recordPlanActuation === false) return undefined;
  const effectiveTransition = action.intent.transition?.effectiveTransition;
  if (effectiveTransition === 'step_down_while_on') return 'limited';
  if (effectiveTransition === 'step_up_while_on' || effectiveTransition === 'restore_from_off_at_low'
    || isSteppedLoadRestoreStepIncrease(action, desiredStepId)) return 'resumed';
  return undefined;
};

const recordSteppedLoadPlanActuation = (
  ctx: ExecutorCommandContext,
  intent: ExecutableSteppedLoadIntent,
  now: number,
  actuation: SteppedLoadPlanActuation | undefined,
  recordActivationAttempt: boolean,
): void => {
  if (actuation === 'limited') {
    ctx.recordShedActuation(intent.id, intent.name, now);
  }
  if (actuation === 'resumed') {
    ctx.recordRestoreActuation(intent.id, intent.name, now);
    if (recordActivationAttempt) ctx.recordActivationAttemptStarted(intent.id, intent.name, now);
  }
};

const isSteppedLoadRestoreStepIncrease = (
  action: ExecutableSteppedLoadDevice,
  desiredStepId: string,
): boolean => {
  const { intent } = action;
  const previousStepId = resolveCommandPreviousStepId(action);
  // Load-bearing, not cosmetic: this gates `recordRestoreActuation`, which
  // stamps the restore cooldown. A shed device observed BELOW its decided rung
  // is commanded up, so the power comparison alone would read that as a restore.
  if (intent.plannedShedTarget !== undefined || !previousStepId) return false;
  const previousStep = getSteppedLoadStep(intent.steppedLoadProfile, previousStepId);
  const desiredStep = getSteppedLoadStep(intent.steppedLoadProfile, desiredStepId);
  return Boolean(previousStep && desiredStep && desiredStep.planningPowerW > previousStep.planningPowerW);
};

/**
 * The stepped twin of `binaryControlDispatch`'s outcome-unknown branch: a write
 * we abandoned at our end is UNKNOWN, not failed, and it is resolved exactly
 * like a slow success. The command stays issued with confirmation REQUIRED, so
 * observed truth still has to arrive through telemetry — nothing here asserts
 * the device moved. What it does assert is that PELS asked, which is what keeps
 * the next cycle from reading the unchanged device as external drift and from
 * re-issuing immediately (a re-issued step command against a device whose hub
 * is already struggling is the thrash this branch exists to stop: because a
 * definite failure writes no pending record, nothing paced the next attempt and
 * the retry cadence WAS the transport timeout, which is how prod produced bursts
 * of a dozen retries spaced exactly 30 s apart against a cloud-backed device
 * that was answering none of them).
 *
 * Never `assume_applied` — that is the one policy that would settle the device
 * on an unacknowledged write.
 */
const markUnacknowledgedSteppedLoadCommand = (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice,
  desiredStep: SteppedLoadStep,
  now: number,
  deviceLimitChange: SteppedDeviceLimitChange | undefined,
): void => {
  // Deliberately WITHOUT the accepted path's `preserveMaterializedConfirmation`
  // guard, and the omission is load-bearing.
  //
  // That guard keeps an existing materialized confirmation rather than
  // downgrading it to pending — sound when the write SUCCEEDED. It does not
  // transfer to a write nobody answered. The caller that sets the flag is the
  // post-activation reassertion (`planExecutorDispatch.ts`), which exists
  // precisely because a binary activation can reset the device-side step limit
  // even when the stale observation still matches the desired step
  // (`lib/executor/AGENTS.md`). Preserving that pre-activation evidence here
  // would let a reassertion nobody acknowledged read as settled, so nothing
  // would retry it and the device would keep running at its reset — possibly
  // HIGHER — rung. Recording the pending state is what keeps it retryable.
  // The one transition that records NOTHING on an unacknowledged write.
  // Seeding an unknown-step device at its lowest rung is a one-shot: the
  // accepted path spends it by setting the `assume_applied` latch, and any
  // record at all — even a plain pending one — marks the device as having a
  // prior step command, which permanently closes the initialization gate for
  // this on-session WITHOUT leaving the assumed step behind. The device would
  // then be commanded straight to its full desired rung, skipping the seed-low
  // ordering that exists for safety, on the one hub that just failed to answer.
  // Recording nothing keeps initialization retriable, which is what a timeout
  // did before this branch existed.
  if (action.intent.transition?.effectiveTransition === 'initialize_unknown_step_at_low') return;
  ctx.markSteppedLoadDesiredStepIssued({
    deviceId: action.intent.id,
    desiredStepId: desiredStep.id,
    previousStepId: resolveCommandPreviousStepId(action),
    issuedAtMs: now,
    unacknowledged: true,
    ...(deviceLimitChange === undefined ? {} : { deviceLimitChange }),
  });
};

const logUnacknowledgedSteppedLoadCommand = (
  action: ExecutableSteppedLoadDevice,
  desiredStep: SteppedLoadStep,
  options: SteppedCommandOptions,
  outcome: UnacknowledgedStep,
): void => {
  const { transition } = action.intent;
  const previousStepId = resolveCommandPreviousStepId(action);
  logger.warn({
    event: 'stepped_load_command_outcome_unknown',
    reasonCode: outcome.reasonCode,
    deviceId: action.intent.id,
    deviceName: action.intent.name,
    targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
    previousStepId: previousStepId ?? null,
    desiredStepId: desiredStep.id,
    planningPowerW: desiredStep.planningPowerW,
    commandPurpose: resolveCommandPurpose(transition, options.commandPurpose),
    // The direction is load-bearing here, not decoration: it selects which
    // cooldown clock the unacknowledged write stamped.
    effectiveTransition: transition?.effectiveTransition ?? 'steady',
    plannedDesiredStepId: (transition ? action.intent.desired.plannedStepId : undefined) ?? desiredStep.id,
    commandTransport: outcome.transport,
    ...(outcome.reasonCode === 'command_request_timed_out' ? { err: outcome.err } : {}),
  });
};

const steppedDeviceLimitChange = (
  ctx: ExecutorCommandContext,
  intent: ExecutableSteppedLoadIntent,
  actuation: SteppedLoadPlanActuation | undefined,
  stepId: string,
): SteppedDeviceLimitChange | undefined => {
  if (ctx.owner !== 'ordinary' || !ctx.recordDeviceLimitChange) return undefined;
  if (actuation === 'limited' && ctx.deviceLimit) {
    return {
      homeId: ctx.homeId,
      deviceName: intent.name,
      change: { kind: 'limited', ...ctx.deviceLimit, action: 'lower_step', stepId },
    };
  }
  if (actuation === 'resumed' && !ctx.deviceLimit && intent.transition?.stepPreparationPurpose !== 'prepare_for_on') {
    return { homeId: ctx.homeId, deviceName: intent.name, change: { kind: 'resumed' } };
  }
  return undefined;
};

/**
 * The cooldown clocks are stamped as if the command landed, in BOTH directions.
 *
 * That is the conservative reading, not a guess: every clock here is
 * RESTRICTIVE with respect to future actuation. `recordShedActuation` writes
 * `lastInstabilityMs`, which drives the exponential restore back-off;
 * `recordRestoreActuation` writes `lastRestoreMs`, the restore cooldown itself.
 * Assuming an unconfirmed write happened therefore delays the next resume
 * whichever way it went — and a resume is the direction that ADDS load. The
 * opposite choice is the unsafe one: if an unacknowledged step-up did land (the
 * common case for a socket we abandoned on a slow-but-alive hub) and nothing
 * stamps the clock, the next rebuild may resume another device with no cooldown
 * at all, stacking load onto a meter that has not yet seen the first increase.
 *
 * Both clocks are home-wide, so neither direction is the "safe" one to skip on
 * blast-radius grounds; the tie is broken by which way the error points.
 *
 * What an unacknowledged write must NOT do is conclude something about the
 * DEVICE. `recordActivationAttemptStarted` opens a starvation activation
 * attempt — a claim that this device began drawing — on evidence that never
 * arrived, so it is suppressed. Same reason the write arms no target-power
 * reachability probe.
 *
 * The retry pacing this used to be credited with is not from these clocks: the
 * pending record's own ladder (`STEPPED_LOAD_COMMAND_RETRY_DELAYS_MS`, 30 s →
 * 2 m → 5 m → 15 m) is what replaced the burst of 30 s-spaced retries.
 */
const recordUnacknowledgedSteppedLoadCommand = (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice,
  desiredStep: SteppedLoadStep,
  now: number,
  options: SteppedCommandOptions,
  outcome: UnacknowledgedStep,
): boolean => {
  const actuation = resolveSteppedLoadPlanActuation(action, desiredStep.id, options);
  const limitChange = steppedDeviceLimitChange(ctx, action.intent, actuation, desiredStep.id);
  markUnacknowledgedSteppedLoadCommand(ctx, action, desiredStep, now, limitChange);
  logUnacknowledgedSteppedLoadCommand(action, desiredStep, options, outcome);
  recordSteppedLoadPlanActuation(ctx, action.intent, now, actuation, false);
  return true;
};

const recordAcceptedSteppedLoadCommand = (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice,
  desiredStep: SteppedLoadStep,
  now: number,
  options: SteppedCommandOptions,
  outcome: AcceptedStep,
): boolean => {
  const actuation = resolveSteppedLoadPlanActuation(action, desiredStep.id, options);
  const limitChange = steppedDeviceLimitChange(ctx, action.intent, actuation, desiredStep.id);
  markAcceptedSteppedLoadCommand(ctx, action, desiredStep, now, options, limitChange, outcome.currentActionReceipt);
  logAcceptedSteppedLoadCommand(action, desiredStep, options, outcome.transport);
  recordSteppedLoadPlanActuation(ctx, action.intent, now, actuation, true);
  return true;
};

const logSteppedCommandFailure = (
  intent: ExecutableSteppedLoadIntent, desiredStep: SteppedLoadStep, error: unknown,
): false => {
  logger.error({
    event: 'stepped_load_command_failed',
    reasonCode: 'command_failed',
    deviceId: intent.id,
    deviceName: intent.name,
    desiredStepId: desiredStep.id,
    planningPowerW: desiredStep.planningPowerW,
  });
  logger.error({
    event: 'executor_stepped_error',
    msg: `Failed to request stepped-load command for ${intent.name}`,
    err: error,
  });
  return false;
};

/**
 * A step the actuator did not issue: a busy device whose previous command is
 * still running, or no command transport at all.
 */
const handleUnrequestedStep = (
  ctx: ExecutorCommandContext,
  intent: ExecutableSteppedLoadIntent,
  desiredStep: SteppedLoadStep,
  result: Extract<ActuatorOutcome, { requested: false }>,
  recordFlowAttempt: ReturnType<ExecutorCommandContext['trackFlowStepAttempt']>,
): boolean => {
  if (result.reason === 'flow_trigger_rejected') {
    if (ctx.isAuthorityCurrent()) recordFlowAttempt?.('rejected');
    return false;
  }
  if (result.reason === 'previous_command_in_flight') {
    return logSteppedLoadCommandSkip(
      intent, 'previous_command_in_flight',
      `Capacity: skip stepped-load command for ${intent.name}, its previous command is still running`,
      { desiredStepId: desiredStep.id },
    );
  }
  return logSteppedLoadCommandSkip(
    intent, 'command_unavailable',
    `Capacity: skip stepped-load command for ${intent.name}, `
      + `no command transport for desired step ${desiredStep.id}`,
    { desiredStepId: desiredStep.id },
  );
};

const recordStepRejectionUnlessConfirmed = (
  ctx: ExecutorCommandContext, intent: ExecutableSteppedLoadIntent, step: SteppedLoadStep, issuedAtMs: number,
): void => {
  if (!ctx.isAuthorityCurrent()) return;
  // Observer may already have consumed matching feedback while the write was in flight.
  const observed = ctx.getObservedState(intent.id);
  const freshReport = observed?.reportedStepId === step.id
    && observed.reportedStepObservedAtMs !== undefined && observed.reportedStepObservedAtMs >= issuedAtMs;
  const freshEcho = observed?.acknowledgedStep?.stepId === step.id
    && observed.acknowledgedStep.observedAtMs >= issuedAtMs;
  if (!freshReport && !freshEcho) {
    ctx.steppedCommandStore.recordNativeStepRejection(ctx.homeId, intent.id, step, issuedAtMs);
  }
};

/** One step command for `action` at `desiredStep`, issued and accounted as `options` says. */
export const executeSteppedLoadCommand = async (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice,
  desiredStep: SteppedLoadStep,
  options: SteppedCommandOptions,
): Promise<boolean> => {
  const { intent } = action;
  const now = Date.now();
  if (isHeldByLifecycleLane(ctx, intent.id) || shouldWaitForStepRetry(ctx, action, desiredStep)
    || isReassertHeld(ctx, intent, 'level', desiredStep.id)) return false;
  if (!ctx.steppedCommandClaim.acquire(
    intent.id,
    ctx.owner,
    desiredStep.id,
    ctx.onSteppedCommandClaimReleased,
  )) return false;
  let accepted = false;
  try {
    const recordFlowAttempt = ctx.trackFlowStepAttempt(
      intent.id, desiredStep.id, now, isDiscretionaryStep(action, desiredStep),
    );
    const result = await ctx.actuator.apply({
      kind: 'step', deviceId: intent.id, profile: intent.steppedLoadProfile,
      desiredStepId: desiredStep.id, planningPowerW: desiredStep.planningPowerW,
      planningCurrentA: resolvePlanningCurrentA(desiredStep), previousStepId: resolveCommandPreviousStepId(action),
    });
    if (!result.requested) {
      if (result.reason === 'step_rejected') {
        recordStepRejectionUnlessConfirmed(ctx, intent, desiredStep, now);
        return logSteppedCommandFailure(intent, desiredStep, result.err);
      }
      return handleUnrequestedStep(ctx, intent, desiredStep, result, recordFlowAttempt);
    }
    if (result.kind !== 'step') throw new Error(`Step actuator returned ${result.kind} outcome for ${intent.id}`);
    if (!ctx.isAuthorityCurrent()) return false;
    if (result.transport === 'flow') recordFlowAttempt?.('requested');
    accepted = result.acknowledged
      ? recordAcceptedSteppedLoadCommand(ctx, action, desiredStep, now, options, result)
      : recordUnacknowledgedSteppedLoadCommand(ctx, action, desiredStep, now, options, result);
    // Seeding an unknown step at the lowest rung assumes the step rather than
    // asking the device to confirm it, so it is no command to contest.
    if (intent.transition?.effectiveTransition !== 'initialize_unknown_step_at_low') {
      ctx.execution.controlContests.commandSent({
        homeId: ctx.homeId, deviceId: intent.id, deviceName: intent.name, setting: 'level', value: desiredStep.id,
        atMs: now,
      });
    }
    return accepted;
  } catch (error) {
    return logSteppedCommandFailure(intent, desiredStep, error);
  } finally {
    ctx.steppedCommandClaim.release(
      intent.id,
      ctx.owner,
      desiredStep.id,
      accepted,
    );
  }
};

// The producer (EV target-power profile builder) pre-resolves each step's
// installation current onto `planningCurrentA`; the executor reads it directly
// instead of dividing the step power by the preset's watts-per-amp. Steps from
// capability-built / non-preset profiles carry no `planningCurrentA`, which is
// the same `0` the watts-per-amp path produced for a missing/unknown preset.
const resolvePlanningCurrentA = (
  desiredStep: SteppedLoadStep,
): number => desiredStep.planningCurrentA ?? 0;
