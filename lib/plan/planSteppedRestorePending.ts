import type { DevicePlanDevice, MeteredDevicePlanDevice } from './planTypes';
import { buildMeterSettlingReason, buildRestorePendingReason } from './planReasonStrings';
import {
  ACKNOWLEDGED_COMMAND_SETTLE_MS, CONTROL_COMMAND_CONFIRMATION_MS,
} from '../ports/controlCommandConfirmation';
import { getSteppedLoadStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import { isPlanDeviceObservedOff, isPlanDeviceObservedOn, isSteppedLoadDevice } from './planSteppedLoad';
import { isMeteredPlanDevice } from './planMeteredDevice';
import { RESTORE_COOLDOWN_MS } from './planConstants';
import { computeRestoreBufferKw } from './restore/accounting';
import { isSteppedLoadCommandInFlight } from '../ports/steppedCommand';

/**
 * `awaiting_settlement` is a step-up the device acknowledged: still in flight,
 * but its unarrived watts are reserved for the whole pass up front
 * (`resolveAcknowledgedStepUpReservationKw`), so it does not hold the restore
 * queue the way an unacknowledged `awaiting_confirmation` does.
 */
export type SteppedRestoreAttemptState = {
  status: 'awaiting_confirmation' | 'awaiting_settlement' | 'awaiting_power_settle' | 'retry_backoff';
  requestedStepId: string;
  requestedPowerKw: number;
  baselinePowerKw: number;
  deltaKw: number;
  remainingSec: number;
  countdownStartedAtMs?: number;
  countdownTotalSec?: number;
};

export type PendingSteppedRestoreHold = {
  reason: ReturnType<typeof buildRestorePendingReason> | ReturnType<typeof buildMeterSettlingReason>;
  remainingSec: number;
  reasonCode: 'waiting_confirmation' | 'meter_settling';
};

export function resolveSteppedRestoreAttemptState(
  dev: DevicePlanDevice,
  requestedStepId: string,
  nowMs: number,
  /** When PELS last restored this device; `undefined` while it never has. */
  lastRestoreMs: number | undefined,
  /** The latest power reading's timestamp (`RestoreTiming.measurementTs`). */
  measurementTs: number | null,
): SteppedRestoreAttemptState | null {
  const baseAttempt = resolveSteppedRestoreBaseAttempt(dev, requestedStepId);
  if (!baseAttempt) return null;
  const pendingAttempt = resolvePendingOrBackoffAttempt(dev, baseAttempt, nowMs);
  if (pendingAttempt) return pendingAttempt;

  if (!baseAttempt.reservation) return null;

  const powerSettleRemainingSec = resolveSteppedRestorePowerSettleRemainingSec(
    dev, lastRestoreMs, measurementTs, nowMs,
  );
  if (powerSettleRemainingSec !== null) {
    return {
      status: 'awaiting_power_settle',
      requestedStepId: baseAttempt.requestedStepId,
      requestedPowerKw: baseAttempt.reservation.requestedPowerKw,
      baselinePowerKw: baseAttempt.reservation.baselinePowerKw,
      deltaKw: baseAttempt.reservation.deltaKw,
      remainingSec: powerSettleRemainingSec,
      countdownStartedAtMs: lastRestoreMs,
      countdownTotalSec: Math.ceil(RESTORE_COOLDOWN_MS / 1000),
    };
  }

  return null;
}

export function buildPendingSteppedRestoreHold(
  attempt: SteppedRestoreAttemptState | null,
): PendingSteppedRestoreHold | null {
  if (!attempt || attempt.status === 'retry_backoff') return null;
  const awaitingCommand = attempt.status === 'awaiting_confirmation' || attempt.status === 'awaiting_settlement';
  return {
    reason: awaitingCommand
      ? buildRestorePendingReason(attempt.remainingSec, {
        countdownStartedAtMs: attempt.countdownStartedAtMs,
        countdownTotalSec: attempt.countdownTotalSec,
      })
      : buildMeterSettlingReason(attempt.remainingSec, {
        countdownStartedAtMs: attempt.countdownStartedAtMs,
        countdownTotalSec: attempt.countdownTotalSec,
      }),
    remainingSec: attempt.remainingSec,
    reasonCode: awaitingCommand
      ? 'waiting_confirmation'
      : 'meter_settling',
  };
}

function resolveSteppedRestoreReservation(
  dev: DevicePlanDevice,
  requestedStepId: string,
): { requestedPowerKw: number; baselinePowerKw: number; deltaKw: number } | null {
  if (!isSteppedLoadDevice(dev)) return null;
  if (dev.lastDesiredStepId !== requestedStepId) return null;

  const requestedStep = getSteppedLoadStep(dev.steppedLoadProfile, requestedStepId);
  if (!requestedStep || requestedStep.planningPowerW <= 0) return null;

  // On/off is kind-aware: a binary stepper via `currentOn`, a step-only stepper
  // (no binary handle) via the step axis (off step ⇒ off). A step-only device
  // parked at its off step must read off here so its off→active restore gets a
  // zero baseline and a non-null reservation (pending-confirmation + headroom gate).
  const observedOff = isPlanDeviceObservedOff(dev);
  const baselineStepId = observedOff
    ? undefined
    : (dev.previousStepId ?? dev.selectedStepId);
  const baselineStep = baselineStepId
    ? getSteppedLoadStep(dev.steppedLoadProfile, baselineStepId)
    : null;
  const baselinePowerKw = observedOff
    ? 0
    : Math.max(0, (baselineStep?.planningPowerW ?? 0) / 1000);
  const requestedPowerKw = requestedStep.planningPowerW / 1000;
  const deltaKw = Math.max(0, requestedPowerKw - baselinePowerKw);
  if (deltaKw <= 0) return null;

  return { requestedPowerKw, baselinePowerKw, deltaKw };
}

function resolveSteppedRestoreBaseAttempt(
  dev: DevicePlanDevice,
  requestedStepId: string,
): {
  requestedStepId: string;
  requestedPowerKw: number;
  baselinePowerKw: number;
  deltaKw: number;
  reservation: { requestedPowerKw: number; baselinePowerKw: number; deltaKw: number } | null;
} | null {
  if (!isSteppedLoadDevice(dev)) return null;
  if (dev.lastDesiredStepId !== requestedStepId) return null;

  const requestedStep = getSteppedLoadStep(dev.steppedLoadProfile, requestedStepId);
  if (!requestedStep) return null;
  const reservation = resolveSteppedRestoreReservation(dev, requestedStepId);
  const requestedPowerKw = requestedStep.planningPowerW / 1000;
  return {
    requestedStepId,
    requestedPowerKw,
    baselinePowerKw: reservation?.baselinePowerKw ?? requestedPowerKw,
    deltaKw: reservation?.deltaKw ?? 0,
    reservation,
  };
}

function resolvePendingOrBackoffAttempt(
  dev: DevicePlanDevice,
  baseAttempt: Pick<SteppedRestoreAttemptState, 'requestedStepId' | 'requestedPowerKw' | 'baselinePowerKw' | 'deltaKw'>,
  nowMs: number,
): SteppedRestoreAttemptState | null {
  if (isSteppedLoadCommandInFlight(dev.stepCommandStatus)) {
    const acknowledged = dev.stepCommandStatus === 'acknowledged';
    const pendingWindowMs = acknowledged ? ACKNOWLEDGED_COMMAND_SETTLE_MS : CONTROL_COMMAND_CONFIRMATION_MS;
    const issuedAtMs = typeof dev.lastStepCommandIssuedAt === 'number'
      ? dev.lastStepCommandIssuedAt
      : nowMs;
    const remainingSec = Math.max(1, Math.ceil((issuedAtMs + pendingWindowMs - nowMs) / 1000));
    return {
      status: acknowledged ? 'awaiting_settlement' : 'awaiting_confirmation',
      ...baseAttempt,
      remainingSec,
      countdownStartedAtMs: issuedAtMs,
      countdownTotalSec: Math.ceil(pendingWindowMs / 1000),
    };
  }

  if (
    dev.stepCommandStatus !== 'stale'
    || typeof dev.nextStepCommandRetryAtMs !== 'number'
    || nowMs >= dev.nextStepCommandRetryAtMs
  ) {
    return null;
  }

  return {
    status: 'retry_backoff',
    ...baseAttempt,
    remainingSec: Math.max(1, Math.ceil((dev.nextStepCommandRetryAtMs - nowMs) / 1000)),
  };
}

function resolveSteppedRestorePowerSettleRemainingSec(
  dev: DevicePlanDevice,
  lastRestoreMs: number | undefined,
  measurementTs: number | null,
  nowMs: number,
): number | null {
  if (dev.stepCommandStatus !== 'success') return null;
  if (typeof lastRestoreMs !== 'number') return null;
  if (measurementTs !== null && measurementTs > lastRestoreMs) return null;
  const remainingMs = (lastRestoreMs + RESTORE_COOLDOWN_MS) - nowMs;
  if (remainingMs <= 0) return null;
  return Math.ceil(remainingMs / 1000);
}

export function resolveSteppedRestoreObservedGapKw(
  dev: MeteredDevicePlanDevice,
  reservation: Pick<SteppedRestoreAttemptState, 'baselinePowerKw' | 'deltaKw'>,
): number {
  const actualKw = dev.currentDrawKw;
  const observedIncrementKw = Math.max(0, actualKw - reservation.baselinePowerKw);
  return Math.max(0, reservation.deltaKw - observedIncrementKw);
}

/**
 * The headroom an acknowledged step-up keeps reserved: the part of its increase
 * the device's draw has not shown yet, plus the restore buffer on it. Debited from
 * the restore pass before any candidate is admitted, so the device it belongs
 * to need not be evaluated first; zero for any other device.
 */
export function resolveAcknowledgedStepUpReservationKw(dev: DevicePlanDevice): number {
  if (dev.stepCommandStatus !== 'acknowledged' || !isMeteredPlanDevice(dev)) return 0;
  if (dev.desiredStepId === undefined) return 0;
  const reservation = resolveSteppedRestoreBaseAttempt(dev, dev.desiredStepId)?.reservation;
  if (!reservation) return 0;
  const gapKw = resolveSteppedRestoreObservedGapKw(dev, reservation);
  return gapKw > 0 ? gapKw + computeRestoreBufferKw(gapKw) : 0;
}

/** Charging can fill the installation's current assignment before the next meter sample. */
export function resolveRunningInstallationReservationKw(dev: DevicePlanDevice): number {
  if (dev.controlAdapter?.chargingInstallation?.mainId !== dev.id
    || !isMeteredPlanDevice(dev) || !isPlanDeviceObservedOn(dev)) return 0;
  if (!isSteppedLoadDevice(dev)) return Math.max(0, dev.residualKw.restore.kw - dev.currentDrawKw);
  const step = getSteppedLoadStep(dev.steppedLoadProfile, dev.selectedStepId);
  return step ? Math.max(0, step.planningPowerW / 1000 - dev.currentDrawKw) : 0;
}
