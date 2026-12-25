import {
  decideBinaryControl,
  type BinaryControlDecision,
  type BinaryControlDecisionSnapshot,
  type ObservedBinaryControlRead,
} from './binaryControlPreflight';
import type { PendingBinaryCommandStore } from '../observer/pendingBinaryCommands';
import type { RelayShedAttempt } from './relayShedRecovery';
import type { ActuatorOutcome } from '../actuator/deviceCommand';
import type { Actuator } from '../actuator/deviceActuator';
import { isDeviceRefusal } from '../utils/homeyHttpStatusError';
import { getLogger } from '../logging/logger';

/**
 * Discriminated dispatch outcome. `decideAndDispatchBinaryControl`
 * collapses this to a boolean for callers that don't distinguish
 * "preflight skipped" from "dispatch failed".
 */
export type DispatchBinaryControlResult =
  | { ok: true }
  | { ok: false; reason: 'dispatch_failed' | 'not_requested' | 'zwave_no_ack' };

/**
 * Outcome of a decide-and-dispatch call, surfaced to executor callers.
 *
 * Every successful dispatch stays pending until observer telemetry confirms
 * the commanded binary value. Transport routing does not change that lifecycle.
 */
export type BinaryControlOutcome =
  | { applied: false; issued?: true }
  | { applied: true };

/**
 * Transport seam for binary-control dispatch. Executor talks to this rather
 * than importing `DeviceTransport` directly. Its one read is the observer's
 * record (`getObservedState`, whose binary axis decides), so the decision cannot consult a
 * transport snapshot the projection has not recorded (stage 5 of the snapshot
 * decomposition); its writes go through the actuator.
 *
 * Carries the observer-owned `pendingBinaryCommandStore` so the
 * dispatcher can record pending entries on every issued command and
 * clear them when the actuator declines or dispatch throws. Per PR #4 of the split, the plan
 * layer no longer touches pending state directly; writes and deletes
 * are both observer-owned (recorded around the dispatch site here,
 * cleared from the declined/failure arms here as well).
 */
export type BinaryControlTransport = {
  relayShed?: import('./relayShedRecovery').RelayShedRecovery;
  getObservedState: ObservedBinaryControlRead;
  pendingBinaryCommandStore: PendingBinaryCommandStore;
  /**
   * The single device write seam. Binary control routes through
   * `actuator.apply({ kind: 'binary', ... })`; transport privately resolves
   * native capability versus Flow routing.
   */
  actuator: Actuator;
  /** False once the issuing lane lost the device mid-write; its outcome is then not recorded. */
  isAuthorityCurrent: () => boolean;
  /** Receives positive acknowledgment after the issuing lane has rechecked authority. */
  onBinaryAcknowledged?: (decision: IssuedBinaryControlDecision) => void;
};

const logger = getLogger('executor/binary-dispatch');

type IssuedBinaryControlDecision = BinaryControlDecision & { startedAtMs: number };

/**
 * Check command preflight against the binary axis from `getObservedState`,
 * then dispatch through the same command transport. Returns `{ applied: true }`
 * when the underlying dispatch succeeded, `{ applied: false }` when preflight
 * skipped or dispatch failed.
 *
 * The decide-and-dispatch pair must share one observation source to avoid
 * deciding against one reading and logging against another; that's why the
 * wrapper sources both from the transport rather than accepting a second
 * observed read.
 */
export async function decideAndDispatchBinaryControl(
  transport: BinaryControlTransport,
  command: BinaryControlDecision,
  snapshot: BinaryControlDecisionSnapshot | undefined,
  forceAgainstReleasedOpposing = false,
): Promise<BinaryControlOutcome> {
  const decision = decideBinaryControl(transport, command, snapshot, forceAgainstReleasedOpposing);
  if (!decision) return { applied: false };
  const result = await dispatchBinaryControlDecision({ decision, transport });
  if (!result.ok) return result.reason === 'zwave_no_ack' ? { applied: false, issued: true } : { applied: false };
  return { applied: true };
}

/**
 * Dispatch a requested command accepted by executor preflight.
 *
 * Pending bookkeeping is observer-owned (PR #4 of the
 * observer/transport split):
 *
 * - On entry, records the pending entry via `transport.pendingBinaryCommandStore.record`
 *   so subsequent cycles see "command in flight". This replaces the
 *   previous write inside `decideBinaryControl` (plan layer).
 * - On success, leaves the entry intact for
 *   `syncPendingBinaryCommands` to clear once telemetry confirms.
 * - When the actuator declines the request, authority is lost, or the transport
 *   gives a DEFINITE failure, clears the entry via
 *   `transport.pendingBinaryCommandStore.clear` so the next cycle can
 *   retry without seeing a stale "already pending" guard.
 * - **A timed-out write is not a definite failure**, so it keeps the entry and
 *   is treated as accepted. The outcome is genuinely unknown — the command may
 *   still land — and only telemetry can settle it. Clearing here would both
 *   claim knowledge PELS does not have and invite a duplicate re-issue into a
 *   live write. It reports `{ ok: true }` for the same reason a success does:
 *   a write left the process, so the device is worth re-reading.
 *
 * The return shape is discriminated so callers can distinguish
 * skipped-by-preflight (handled by `decideAndDispatchBinaryControl`'s null
 * branch) from a declined request or dispatch failure.
 */
export async function dispatchBinaryControlDecision(params: {
  decision: BinaryControlDecision;
  transport: BinaryControlTransport;
}): Promise<DispatchBinaryControlResult> {
  const { transport } = params;
  const decision: IssuedBinaryControlDecision = { ...params.decision, startedAtMs: Date.now() };
  const intent = decision.capacityShed;
  const attempt = intent && transport.relayShed?.begin(intent);
  recordPendingForDispatch(transport.pendingBinaryCommandStore, decision, attempt?.sameValue === true);
  try {
    const outcome = await transport.actuator.apply({
      kind: 'binary', deviceId: decision.deviceId, desired: decision.desired,
      ...(decision.binarySwitchGeneration !== undefined
        ? { binarySwitchGeneration: decision.binarySwitchGeneration } : {}),
      ...(decision.lastResortMaximumW === undefined ? {} : { lastResortMaximumW: decision.lastResortMaximumW }),
    });
    if (!outcome.requested) {
      attempt?.finish('failed');
      clearDispatchedCommand(transport.pendingBinaryCommandStore, decision);
      return { ok: false, reason: 'not_requested' };
    }
    if (outcome.kind !== 'binary') {
      throw new Error(`Binary actuator returned ${outcome.kind} outcome for ${decision.deviceId}`);
    }
    if (!transport.isAuthorityCurrent()) {
      attempt?.finish('failed');
      clearDispatchedCommand(transport.pendingBinaryCommandStore, decision);
      return { ok: false, reason: 'not_requested' };
    }
    return handleBinaryOutcome(transport, decision, outcome, attempt);
  } catch (caughtError) {
    attempt?.finish('failed');
    // Everything else is a definite answer — a rejection, a 4xx/5xx, a guard
    // that declined. Nothing is in flight, so the entry goes and the next cycle
    // may retry without tripping its own guard. Only the device itself saying
    // no, while this lane still owns it, is a refusal that waits out a backoff.
    const refused = isDeviceRefusal(caughtError) && transport.isAuthorityCurrent();
    return recordDispatchFailure(transport, decision, caughtError, refused ? 'refused' : 'failed');
  }
}

/**
 * A write that did not take. `refused`: the device answered it with an error
 * (`isDeviceRefusal`). `failed`: anything else, such as a Z-Wave relay that
 * sent no acknowledgement, a Z-Wave command Homey could not send, a transport
 * failure or a PELS-side guard; the next meter decision may retry it as before.
 */
function recordDispatchFailure(
  transport: BinaryControlTransport, decision: IssuedBinaryControlDecision, err: unknown,
  failure: 'refused' | 'failed',
): DispatchBinaryControlResult {
  transport.pendingBinaryCommandStore.recordDispatchFailed(
    decision.deviceId, failure === 'refused' ? { ...decision, refused: true } : decision,
  );
  clearDispatchedCommand(transport.pendingBinaryCommandStore, decision);
  emitBinaryCommandFailure({ decision, err });
  return { ok: false, reason: 'dispatch_failed' };
}

function handleBinaryOutcome(
  transport: BinaryControlTransport, decision: IssuedBinaryControlDecision,
  outcome: Extract<ActuatorOutcome, { requested: true; kind: 'binary' }>, attempt: RelayShedAttempt | undefined,
): DispatchBinaryControlResult {
  if (!outcome.acknowledged && outcome.reason === 'zwave_no_ack') {
    if (!attempt) return recordDispatchFailure(transport, decision, outcome.err, 'failed');
    attempt.finish('no_ack', outcome.relayBinding);
    return recordNoAck(transport, decision, outcome.err);
  }
  transport.pendingBinaryCommandStore.recordDispatchAccepted(decision.deviceId, decision);
  if (outcome.acknowledged) {
    attempt?.finish('accepted', outcome.relayBinding, outcome.unflaggedRelay);
    transport.onBinaryAcknowledged?.(decision);
    emitBinaryCommandSuccess({ decision });
  } else {
    attempt?.finish('unknown');
    emitBinaryCommandOutcomeUnknown({ decision, err: outcome.err });
  }
  return { ok: true };
}

function recordNoAck(transport: BinaryControlTransport, decision: IssuedBinaryControlDecision, err: unknown)
  : DispatchBinaryControlResult {
  transport.pendingBinaryCommandStore.recordDispatchFailed(decision.deviceId, decision);
  clearDispatchedCommand(transport.pendingBinaryCommandStore, decision);
  logger.warn({ event: 'binary_command_outcome_unknown', reasonCode: 'zwave_no_ack',
    deviceId: decision.deviceId, deviceName: decision.name, desired: decision.desired, err });
  return { ok: false, reason: 'zwave_no_ack' };
}

function clearDispatchedCommand(store: PendingBinaryCommandStore, decision: IssuedBinaryControlDecision): void {
  const current = store.peek(decision.deviceId);
  if (current?.startedMs === decision.startedAtMs && current.desired === decision.desired
      && current.binarySwitchGeneration === decision.binarySwitchGeneration) {
    store.clear(decision.deviceId);
  }
}

function recordPendingForDispatch(
  store: PendingBinaryCommandStore, decision: IssuedBinaryControlDecision, sameValueOff: boolean,
): void {
  store.record(decision.deviceId, {
    desired: decision.desired,
    startedMs: decision.startedAtMs,
    ...(decision.binarySwitchGeneration !== undefined
      ? { binarySwitchGeneration: decision.binarySwitchGeneration } : {}),
    logContext: decision.logContext,
    ...(decision.lastResortMaximumW === undefined ? {} : { lastResortMaximumW: decision.lastResortMaximumW }),
    ...(sameValueOff || decision.relayReleaseRepeat ? { relayRepeat: true } : {}),
    ...(decision.lifecycleRelease ? { lifecycleRelease: true } : {}),
    ...(decision.deviceLimitChange ? { deviceLimitChange: decision.deviceLimitChange } : {}),
  });
}

function emitBinaryCommandSuccess(params: {
  decision: BinaryControlDecision;
}): void {
  const { decision } = params;
  logger.info({
    event: 'binary_command_succeeded',
    deviceId: decision.deviceId,
    deviceName: decision.name,
    controlAxis: 'binary',
    desired: decision.desired,
    logContext: decision.logContext,
  });
}

function emitBinaryCommandFailure(params: {
  decision: BinaryControlDecision;
  err: unknown;
}): void {
  const { decision, err } = params;
  logger.error({
    event: 'binary_command_failed',
    reasonCode: 'control_request_failed',
    deviceId: decision.deviceId,
    deviceName: decision.name,
    desired: decision.desired,
    controlAxis: 'binary',
    logContext: decision.logContext,
    err,
  });
}

/**
 * Deliberately neither the success nor the failure event. It is not
 * `binary_command_succeeded`, because nothing confirmed the device changed; it
 * is not `binary_command_failed`, because nothing confirmed it did not. Keeping
 * a third event means a prod log can separate "the hub said no" from "the hub
 * never answered" — the pair used to be indistinguishable, which is what let a
 * timeout quietly erase an in-flight command.
 */
function emitBinaryCommandOutcomeUnknown(params: {
  decision: BinaryControlDecision;
  err: unknown;
}): void {
  const { decision, err } = params;
  logger.warn({
    event: 'binary_command_outcome_unknown',
    reasonCode: 'control_request_timed_out',
    deviceId: decision.deviceId,
    deviceName: decision.name,
    desired: decision.desired,
    controlAxis: 'binary',
    logContext: decision.logContext,
    err,
  });
}


