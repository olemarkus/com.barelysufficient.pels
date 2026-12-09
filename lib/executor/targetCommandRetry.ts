/**
 * Send / retry / skip for one temperature-target command, and the attempt
 * bookkeeping that backs it off.
 *
 * Executor-owned: this is command materialization — "has my write landed, and
 * when may I re-issue it?" — not a planner decision about desired state
 * (`lib/AGENTS.md` § Layer boundaries). Pending observation and pruning
 * live beside it in `pendingTargetObservation.ts`; plan decoration reads
 * the executor-owned facts without mutating them.
 *
 * The executor owns both retry records and their observation lifecycle.
 * A newly decided target reconciles ordinary records before dispatch; a target
 * the plan no longer wants drops its old retry history. Lifecycle fallback
 * uses a separate store and is not reconciled against ordinary plans.
 */
import { TARGET_COMMAND_RETRY_DELAYS_MS } from './commandRetrySchedule';
import type { PendingTargetCommandState, ExecutionState } from './executionState';
import type { DeviceLimitChange } from '../ports/deviceLimitEvents';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../ports/controlCommandConfirmation';

type PendingTargetStore = Pick<ExecutionState, 'pendingTargetCommands'>;

type PendingTargetDecision =
  | { type: 'send' }
  | { type: 'retry'; pending: PendingTargetCommandState }
  | { type: 'skip'; pending: PendingTargetCommandState; remainingMs: number };

export function getPendingTargetCommandDecision(
  state: PendingTargetStore,
  deviceId: string,
  desired: number,
  nowMs: number,
): PendingTargetDecision {
  const pending = state.pendingTargetCommands[deviceId];
  if (!pending || pending.desired !== desired) {
    return { type: 'send' };
  }
  if (nowMs >= pending.nextRetryAtMs) {
    return { type: 'retry', pending };
  }
  return {
    type: 'skip',
    pending,
    remainingMs: pending.nextRetryAtMs - nowMs,
  };
}

/** Record the transport outcome of one temperature-target dispatch. */
export function recordTargetCommandAttempt(
  state: PendingTargetStore,
  deviceId: string,
  desired: number,
  nowMs: number,
  status: PendingTargetCommandState['status'],
  observedValue: unknown,
  deviceLimitChange?: DeviceLimitChange,
): PendingTargetCommandState {
  const { pendingTargetCommands } = state;
  const previous = pendingTargetCommands[deviceId];
  const isRetry = previous !== undefined && previous.desired === desired;
  const retryCount = isRetry ? previous.retryCount + 1 : 0;
  const waitingConfirmation = status === 'waiting_confirmation';
  const retainedObservedValue = isRetry ? previous.lastObservedValue : undefined;
  const limitAttribution = deviceLimitChange ?? (isRetry ? previous.deviceLimitChange : undefined);
  const entry: PendingTargetCommandState = {
    desired,
    ...(limitAttribution === undefined ? {} : { deviceLimitChange: limitAttribution }),
    startedMs: isRetry ? previous.startedMs : nowMs,
    lastAttemptMs: nowMs,
    retryCount,
    failedAttempts: countFailedAttempts(previous, desired, status),
    nextRetryAtMs: nowMs + (waitingConfirmation && !isRetry
      ? CONTROL_COMMAND_CONFIRMATION_MS
      : getTargetCommandRetryDelayMs(retryCount)),
    status,
    lastObservedValue: observedValue !== undefined ? observedValue : retainedObservedValue,
    lastObservedSource: isRetry ? previous.lastObservedSource : undefined,
    lastObservedAtMs: isRetry ? previous.lastObservedAtMs : undefined,
    lastWaitingLogAtMs: waitingConfirmation && isRetry ? previous.lastWaitingLogAtMs : undefined,
  };
  // eslint-disable-next-line functional/immutable-data -- Executor-owned pending-command store owns this entry.
  pendingTargetCommands[deviceId] = entry;
  return entry;
}

/** Keep failure evidence across an accepted retry until the pending setpoint settles. */
function countFailedAttempts(
  previous: PendingTargetCommandState | undefined,
  desired: number,
  status: PendingTargetCommandState['status'],
): number | undefined {
  const count = (previous?.desired === desired ? previous.failedAttempts ?? 0 : 0)
    + (status === 'temporary_unavailable' ? 1 : 0);
  return count || undefined;
}

function getTargetCommandRetryDelayMs(retryCount: number): number {
  const index = Math.min(retryCount, TARGET_COMMAND_RETRY_DELAYS_MS.length - 1);
  // The ladder is a fixed const tuple and the index is clamped to its last rung, so the
  // lookup can only miss for a negative retry count — which reads as "no retry yet", the
  // first rung.
  return TARGET_COMMAND_RETRY_DELAYS_MS[index] ?? TARGET_COMMAND_RETRY_DELAYS_MS[0];
}
