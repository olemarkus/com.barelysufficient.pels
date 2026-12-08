import type { HomeBatteryPowerObservation } from '../../packages/contracts/src/types';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import type { StorageDecidedDevice, StorageDecision } from '../planContract/storageDecision';
import type { BatteryCommandKeepAlive, BatteryLeverRead } from '../ports/batteryControlOwner';
import { isCommandSpacingMet, logSetpointHeld, resolveExportTurnAtMs, resolveSetpointHold } from './batteryCommandHold';
import {
  afterFailedSend, hasSetpointProgress, isResendDue, nextKeepAliveAtMs, sendRetry,
  type FailedSendRetry, type SentBatterySetpoint,
} from './batteryCommandRetry';
import type { ExecutorDeviceReadDeps } from './executorDeviceRead';

/** A meter move smaller than this share of the battery's says nothing about the sign. */
const SIGN_CHECK_MIN_METER_SHARE = 0.5;

/** Did the meter move as the battery says its own power moved? */
export type SignSample = 'agrees' | 'inverted' | 'none';

export function resolveSignSample(batteryDeltaW: number, meterDeltaW: number): SignSample {
  if (Math.abs(meterDeltaW) < Math.abs(batteryDeltaW) * SIGN_CHECK_MIN_METER_SHARE) return 'none';
  return Math.sign(meterDeltaW) === Math.sign(batteryDeltaW) ? 'agrees' : 'inverted';
}

/** The managed devices' own metered draw, W: everything metered except batteries and panels. */
export const readManagedDrawW = (devices: ExecutorDeviceReadDeps): number => (
  devices.getDeviceConfigurations().reduce((totalW, configuration) => {
    if (configuration.isBatteryOrSolar) return totalW;
    const observed = devices.getObservedState(configuration.id);
    return observed !== undefined && hasObservedMeasuredPower(observed)
      ? totalW + observed.measuredPowerKw * 1000
      : totalW;
  }, 0)
);

/** The meter and managed draw when the setpoint went out, W, and the last meter sample checked. */
type SignBaseline = { meterW: number; managedW: number; lastAtMs: number };

/** Waiting for the verdict, sampling the sign of a followed step, or done. */
export type SetpointCommandPhase =
  | { kind: 'pending'; baseline: SignBaseline | 'unavailable' }
  | { kind: 'sign_check'; baseline: SignBaseline; lastSample: SignSample; samples: number }
  | { kind: 'done' };

/** A Passive action issued to leave native balancing. */
export type OwnModeExit = { sentAtMs: number; previousPassiveAtMs?: number };

export type SetpointCommandRecord = FailedSendRetry & SentBatterySetpoint & {
  kind: 'setpoint';
  /** Next lease renewal, or infinity when the battery holds the setpoint until the next. */
  keepAliveDueAtMs: number;
  /** First unanswered send, so replacement decisions cannot postpone failure forever. */
  unansweredSinceMs: number;
  /** Most recent send, including a lease renewal. */
  lastCommandAtMs: number;
  /** A price schedule governs the timing of this setpoint. */
  scheduled: boolean;
  /** When the battery last turned toward export, for direction dwell. */
  exportTurnAtMs?: number;
  /** Last decision held behind this setpoint and already logged. */
  heldSetpointW: number | null;
  /** When the first Passive write after native balancing went out. */
  ownModeExit?: OwnModeExit;
  /** A temporary 0 W mode transition while another battery exits Auto. */
  ownModeExitPreparation?: true;
  phase: SetpointCommandPhase;
};

export type OwnModeCommandRecord = FailedSendRetry & {
  kind: 'own_mode';
  lastCommandAtMs: number;
  /** Auto may have remained in force, so Homey will not re-date its value. */
  autoBeforeSendAtMs?: number;
  phase: { kind: 'pending' } | { kind: 'done'; observedAtMs: number };
};

export type StorageCommandRecord = SetpointCommandRecord | OwnModeCommandRecord;

/** A setpoint drifts when its change or keep-alive is due. Log a held decision only once. */
export function hasRecordedSetpointDrift(
  commands: Map<string, StorageCommandRecord>,
  device: StorageDecidedDevice,
  record: SetpointCommandRecord,
  decision: Extract<StorageDecision, { kind: 'setpoint' }>,
  control: Extract<BatteryLeverRead, { kind: 'setpoint' }>,
): boolean {
  const nowMs = Date.now();
  const resendDue = (): boolean => control.claimHeld && isResendDue(record, control.keepAliveFor, nowMs)
    && isCommandSpacingMet(record, control.pacing, nowMs);
  if (record.setpointW === decision.setpointW) return resendDue();
  const hold = resolveSetpointHold(record, decision, control.pacing, nowMs);
  if (hold.kind === 'send') return true;
  if (hold.kind === 'within_tolerance') return resendDue();
  if (record.heldSetpointW !== decision.setpointW) {
    commands.set(device.id, { ...record, heldSetpointW: decision.setpointW });
    logSetpointHeld(device, record.setpointW, decision.setpointW, hold);
  }
  return false;
}

/** A failed keep-alive gets another try before its lease expires. */
export const KEEP_ALIVE_RETRY_MS = 20_000;

export function recordFailedSetpoint(
  commands: Map<string, StorageCommandRecord>, deviceId: string, nowMs: number, keepAlive?: BatteryCommandKeepAlive,
): void {
  const record = commands.get(deviceId);
  if (record?.kind !== 'setpoint') return;
  const due = keepAlive ? nextKeepAliveAtMs(keepAlive, nowMs, KEEP_ALIVE_RETRY_MS) : record.keepAliveDueAtMs;
  commands.set(deviceId, { ...record, keepAliveDueAtMs: due, ...afterFailedSend(record, nowMs) });
}

/** The re-send keeps the setpoint's current verification. */
export function recordSetpointKeepAlive(
  commands: Map<string, StorageCommandRecord>, deviceId: string, dueAtMs: number, nowMs: number,
): void {
  const record = commands.get(deviceId);
  if (record?.kind === 'setpoint') {
    commands.set(deviceId, { ...record, keepAliveDueAtMs: dueAtMs, lastCommandAtMs: nowMs });
  }
}

/** Each replacement gets a settling window, bounded by the first unanswered send. */
export function makeSetpointCommandRecord(
  decision: Extract<StorageDecision, { kind: 'setpoint' }>,
  previous: StorageCommandRecord | undefined,
  power: HomeBatteryPowerObservation,
  nowMs: number,
  keepAlive: BatteryCommandKeepAlive,
  baseline: SignBaseline | 'unavailable',
  ownModeExit: OwnModeExit | undefined,
): SetpointCommandRecord {
  const prior = previous?.kind === 'setpoint' ? previous : undefined;
  const inForce = ownModeExit === undefined ? prior : undefined;
  return {
    kind: 'setpoint',
    setpointW: decision.setpointW,
    stepW: decision.stepW,
    issuedAtMs: nowMs,
    lastCommandAtMs: nowMs,
    scheduled: decision.scheduleAuthority !== undefined,
    exportTurnAtMs: resolveExportTurnAtMs(inForce, decision.setpointW, nowMs),
    keepAliveDueAtMs: nextKeepAliveAtMs(keepAlive, nowMs),
    unansweredSinceMs: inForce?.phase.kind === 'pending' && !hasSetpointProgress(inForce, power)
      ? inForce.unansweredSinceMs : nowMs,
    ...sendRetry(prior),
    startSignedW: power.signedW,
    heldSetpointW: null,
    ownModeExit: ownModeExit ?? prior?.ownModeExit,
    phase: { kind: 'pending', baseline },
  };
}
