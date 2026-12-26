import { spendPowerHeadroom } from './powerLimitMath';
import type { DevicePlanDevice, MeteredDevicePlanDevice } from './planTypes';
import {
  PLAN_REASON_CODES,
  type DeviceReason,
} from '../../packages/shared-domain/src/planReasonSemantics';
import {
  buildReserveAdmittedLogFields,
  buildReservedForStartReason,
  getActivationPenaltyLevel,
  resolveActivationRestoreBlock,
  resolveReserveAdmission,
  type ReserveAdmitted,
  type ReserveInsufficient,
} from './admission';
import { resolveRestorePowerSource } from './restore/accounting';
import { canAttemptBatchContinuation, canJoinOpenBatch, recordBatchAdmission } from './restore/batch';
import { shouldWaitForOtherRecovery } from './restore/coordination';
import { getRestoreNeed } from './restore/support';
import { buildRestoreHeadroomReason, type PlanReasonDecision } from './planReasonStrings';
import {
  resolveRestoreDecisionPhase,
} from './admission';
import { buildRestoreEvidenceLogFields, resolveMeterSettlingReason } from './restore/timing';
import { emitRestoreDebugEventOnChange } from './planDebugDedupe';
import type { HoldLoopState, HoldPass } from './planReasonsShared';

/** Hold a device at its observed shed floor until the last restore has a newer reading. */
export function resolveMeterSettlingHold(
  pass: HoldPass,
  wasShedLastPlan: boolean,
  observedAtShedFloor: boolean,
): HoldDecision | null {
  const { state } = pass;
  const { timing } = pass.restoreResult;
  const { sheddingActive, guardInShortfall } = pass.sheddingPlan;
  if (!wasShedLastPlan || !observedAtShedFloor || guardInShortfall || sheddingActive
    || timing.inCooldown || timing.inStartupStabilization) return null;
  const reason = resolveMeterSettlingReason(timing, state.actuation.lastRestoreMs);
  if (reason === null) return null;
  return { type: 'hold', reason: { code: 'existing', reason } };
}

export type HoldDecision =
  | { type: 'skip' }
  | { type: 'restore'; availableHeadroom: number | null; restoredOneThisCycle: boolean }
  | { type: 'hold'; reason: PlanReasonDecision };

function emitRestoreRejectedDebug(
  pass: HoldPass,
  dev: DevicePlanDevice,
  restoreDebugKey: string,
  /**
   * Which gate rejected the restore, as a code. Required, and required here
   * rather than left to each caller's payload: these branches differ only in
   * their numbers, and two of them (insufficient power, restore gate) carry the
   * same numeric fields. With the payload serving as its own dedupe signature,
   * dropping it would let a transition BETWEEN causes be suppressed whenever
   * the numbers happened to match.
   */
  rejectionReason: string,
  payload: Record<string, unknown>,
): void {
  const { state } = pass;
  const phase = resolveRestoreDecisionPhase(state.currentRebuildTrigger);
  emitRestoreDebugEventOnChange(state, restoreDebugKey, {
    event: 'restore_rejected',
    restoreType: 'target',
    deviceId: dev.id,
    deviceName: dev.name,
    phase,
    rejectionReason,
    ...payload,
  });
}

export function resolveActivationBackoffHold(
  pass: HoldPass,
  dev: DevicePlanDevice,
  availableHeadroom: number | null,
): HoldDecision | null {
  const { state } = pass;
  const { timing } = pass.restoreResult;
  const restoreDebugKey = `target:${dev.id}`;
  const block = resolveActivationRestoreBlock(state, dev.id, timing.nowTs);
  if (block === null) return null;

  const reason: PlanReasonDecision = {
    code: 'activation_backoff',
    remainingMs: block.remainingMs,
    countdownTiming: { countdownStartedAtMs: block.countdownStartedAtMs, countdownTotalSec: block.countdownTotalSec },
  };
  emitRestoreRejectedDebug(pass, dev, restoreDebugKey, PLAN_REASON_CODES.activationBackoff, {
      availableKw: availableHeadroom,
      decision: 'rejected',
      penaltyLevel: getActivationPenaltyLevel(state, dev.id),
    });
  return { type: 'hold', reason };
}

export function resolveInsufficientHeadroomHold(
  pass: HoldPass,
  dev: DevicePlanDevice,
  restoreNeed: ReturnType<typeof getRestoreNeed>,
  reserved: ReserveInsufficient,
): HoldDecision {
  const restoreDebugKey = `target:${dev.id}`;
  const { admission, availableKw: availableHeadroom } = reserved;

  const reason: PlanReasonDecision = {
    code: 'existing',
    reason: buildRestoreHeadroomReason(
      restoreNeed.needed, availableHeadroom, admission.marginKw, restoreNeed.penaltyExtraKw, null, null,
    ),
  };
  emitRestoreRejectedDebug(pass, dev, restoreDebugKey, PLAN_REASON_CODES.insufficientHeadroom, {
      estimatedPowerKw: restoreNeed.devPower,
      powerSource: resolveRestorePowerSource(dev),
      neededKw: restoreNeed.needed,
      availableKw: availableHeadroom,
      marginKw: admission.marginKw,
      decision: 'rejected',
      penaltyLevel: restoreNeed.penaltyLevel > 0 ? restoreNeed.penaltyLevel : undefined,
      penaltyExtraKw: restoreNeed.penaltyLevel > 0 ? restoreNeed.penaltyExtraKw : undefined,
      ...buildRestoreEvidenceLogFields(pass.restoreResult.timing),
    });
  return { type: 'hold', reason };
}

export function resolveRestoreGateHold(
  pass: HoldPass,
  dev: DevicePlanDevice,
  loop: HoldLoopState,
  restoreNeed: ReturnType<typeof getRestoreNeed>,
  reserved: ReserveAdmitted,
): HoldDecision | null {
  const { availableHeadroom, restoredOneThisCycle } = loop;
  const restoreDebugKey = `target:${dev.id}`;
  // After this cycle's first restore, a raise needs room in the open batch.
  if (!restoredOneThisCycle || canJoinOpenBatch(pass.restoreResult.batchState, restoreNeed.needed)) return null;
  const gateReason: DeviceReason = { code: PLAN_REASON_CODES.restoreThrottled };

  const reason: PlanReasonDecision = { code: 'existing', reason: gateReason };
  emitRestoreRejectedDebug(pass, dev, restoreDebugKey, gateReason.code, {
      estimatedPowerKw: restoreNeed.devPower,
      powerSource: resolveRestorePowerSource(dev),
      neededKw: restoreNeed.needed,
      availableKw: availableHeadroom,
      penaltyLevel: restoreNeed.penaltyLevel > 0 ? restoreNeed.penaltyLevel : undefined,
      penaltyExtraKw: restoreNeed.penaltyLevel > 0 ? restoreNeed.penaltyExtraKw : undefined,
      marginKw: buildReserveAdmittedLogFields(reserved).marginKw,
      decision: 'rejected',
    });
  return { type: 'hold', reason };
}

/**
 * Another device's restore is still unconfirmed, so this raise waits, as every
 * other start does. Off its limit the device keeps the actuating shed reason:
 * the wait builds no command, and the limit must still be sent.
 */
function resolveOtherRecoveryHold(
  pass: HoldPass,
  dev: DevicePlanDevice,
  loop: HoldLoopState,
  observedAtShedFloor: boolean,
  baseShedReason: PlanReasonDecision | undefined,
): HoldDecision | null {
  const batchContinuation = loop.restoredOneThisCycle && canAttemptBatchContinuation(pass.restoreResult.batchState);
  if (!shouldWaitForOtherRecovery(pass.planDeviceMap, dev.id, batchContinuation)) return null;
  if (!observedAtShedFloor && baseShedReason !== undefined) return { type: 'hold', reason: baseShedReason };
  const reason: DeviceReason = { code: PLAN_REASON_CODES.waitingForOtherDevices };
  emitRestoreRejectedDebug(pass, dev, `target:${dev.id}`, reason.code, {
    availableKw: loop.availableHeadroom, decision: 'rejected',
  });
  return { type: 'hold', reason: { code: 'existing', reason } };
}

export function resolveRestoreDecision(
  pass: HoldPass,
  dev: MeteredDevicePlanDevice,
  loop: HoldLoopState,
  /**
   * Whether the DEVICE currently reports the shed-floor target. A reserve block
   * on a device that has not reached its floor must keep the actuating shed
   * reason, because `reservedForStart` builds no intent — swapping it in early
   * would stop the pending floor command's retry while the device keeps drawing
   * inside the reserved block.
   */
  observedAtShedFloor: boolean,
  baseShedReason: PlanReasonDecision | undefined,
): HoldDecision {
  const { state } = pass;
  const { restoredThisCycle, headroomReserves, timing } = pass.restoreResult;
  const { availableHeadroom } = loop;
  const phase = resolveRestoreDecisionPhase(state.currentRebuildTrigger);
  const restoreDebugKey = `target:${dev.id}`;
  const recoveryHold = resolveOtherRecoveryHold(pass, dev, loop, observedAtShedFloor, baseShedReason);
  if (recoveryHold) return recoveryHold;
  const setbackHold = resolveActivationBackoffHold(pass, dev, availableHeadroom);
  if (setbackHold) return setbackHold;

  const restoreNeed = getRestoreNeed(dev, state, timing.nowTs, undefined);
  // Admit against the power this device may actually claim: raw available power
  // minus any startup reservation held by a strictly higher-priority device that
  // (`restore/gating.ts`). Without it, a setpoint raise was the one restore that
  // could take a reserved block: PELS itself giving the promised power away.
  const reserved = resolveReserveAdmission(dev, availableHeadroom, restoreNeed.needed, headroomReserves);
  if (reserved.kind === 'blocked_by_reserve') {
    // Enough raw power — it is just promised to a device about to start. Name
    // the holder on the card; this lane has no swap fallback to defeat.
    //
    // Unless the device has not actually reached its shed floor yet: then the
    // original shed must keep asserting (an ACTUATING reason), because
    // `reservedForStart` is in the `restoreAdmissionHold` class and
    // builds no intent — swapping it in early would stop the pending floor
    // command's retry while the device keeps drawing inside the reserved
    // block.
    if (observedAtShedFloor !== true && baseShedReason !== undefined) {
      return { type: 'hold', reason: baseShedReason };
    }
    const reservedReason = buildReservedForStartReason(reserved.holderName);
    emitRestoreRejectedDebug(pass, dev, restoreDebugKey, reservedReason.code, {
        estimatedPowerKw: restoreNeed.devPower,
        powerSource: resolveRestorePowerSource(dev),
        neededKw: restoreNeed.needed,
        availableKw: availableHeadroom,
        reservedKw: reserved.reservedKw,
        decision: 'rejected',
      });
    return { type: 'hold', reason: { code: 'existing', reason: reservedReason } };
  }
  if (reserved.kind === 'insufficient') return resolveInsufficientHeadroomHold(pass, dev, restoreNeed, reserved);
  const gateHold = resolveRestoreGateHold(pass, dev, loop, restoreNeed, reserved);
  if (gateHold) return gateHold;
  restoredThisCycle.add(dev.id);
  recordBatchAdmission(pass.restoreResult.batchState, restoreNeed.needed);
  const powerSource = resolveRestorePowerSource(dev);
  emitRestoreDebugEventOnChange(state, restoreDebugKey, {
    event: 'restore_admitted',
    restoreType: 'target',
    deviceId: dev.id,
    deviceName: dev.name,
    phase,
    estimatedPowerKw: restoreNeed.devPower,
    powerSource,
    neededKw: restoreNeed.needed,
    availableKw: availableHeadroom,
    marginKw: buildReserveAdmittedLogFields(reserved).marginKw,
    decision: 'admitted',
    penaltyLevel: restoreNeed.penaltyLevel > 0 ? restoreNeed.penaltyLevel : undefined,
    penaltyExtraKw: restoreNeed.penaltyLevel > 0 ? restoreNeed.penaltyExtraKw : undefined,
    ...buildRestoreEvidenceLogFields(timing),
  });
  return {
    type: 'restore',
    availableHeadroom: spendPowerHeadroom(availableHeadroom, restoreNeed.needed),
    restoredOneThisCycle: true,
  };
}
