import type { StorageDecision } from '../planContract/storageDecision';
import { storageSetpointToleranceW } from '../planContract/storageDecision';
import type { BatteryCommandPacing } from '../ports/batteryControlOwner';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../ports/controlCommandConfirmation';
import { getDebugEmitter } from '../logging/logger';

const emitBatteryDebug = getDebugEmitter('executor/battery', 'plan');

/**
 * How long a setpoint that started a discharge or stopped a charge holds
 * before a new one may turn the battery back, ms. A house load that wanders
 * around the deadband would otherwise flip the battery between discharge and
 * idle with every plan.
 */
export const DIRECTION_DWELL_MS = 2 * 60 * 1000;

/** Why a new setpoint waits behind the one in force, and when it is due. */
export type SetpointHoldReason = 'retry_backoff' | 'spacing' | 'pacing' | 'answer' | 'direction_dwell' | 'mode_dwell';

/**
 * How long a switch into or out of the battery's own Auto mode holds before
 * PELS switches it back, ms. Like the direction dwell, it keeps a house load
 * that wanders around a decision boundary from flipping the mode every plan.
 */
export const OWN_MODE_DWELL_MS = DIRECTION_DWELL_MS;

/**
 * Whether a decided setpoint goes out now: `send`, `within_tolerance` of the
 * one in force (the same command, sent only with its keep-alive), or `held`
 * until `dueAtMs`.
 */
export type SetpointHold =
  | { kind: 'send' }
  | { kind: 'within_tolerance' }
  | { kind: 'held'; reason: SetpointHoldReason; dueAtMs: number };

/** The setpoint in force, as the storage lane recorded it. */
export type SetpointInForce = {
  setpointW: number;
  stepW: number;
  issuedAtMs: number;
  /** When the last command for it went out, a keep-alive included. */
  lastCommandAtMs: number;
  /** Whether a write of it ever went out. */
  landed: boolean;
  failedSends: number;
  retryAtMs: number;
  /** Whether a price schedule decided it: its timing is the schedule's. */
  scheduled: boolean;
  /**
   * When the battery last turned toward export (started a discharge or
   * stopped a charge), kept through later changes on the same side; absent
   * once a setpoint turned it back.
   */
  exportTurnAtMs?: number;
  /** Where its verification is: `pending` while it waits for its verdict. */
  phase: { kind: 'pending' | 'sign_check' | 'done' };
};

const SEND: SetpointHold = { kind: 'send' };
const WITHIN_TOLERANCE: SetpointHold = { kind: 'within_tolerance' };

/** Whether a setpoint stops a discharge or starts a charge (PELS's sign). */
const turnsTowardImport = (inForceW: number, setpointW: number): boolean => (
  (inForceW < 0 && setpointW >= 0) || (inForceW <= 0 && setpointW > 0)
);

/** Whether a setpoint starts a discharge or stops a charge (PELS's sign). */
const turnsTowardExport = (inForceW: number, setpointW: number): boolean => (
  turnsTowardImport(setpointW, inForceW)
);

const heldUntil = (reason: SetpointHoldReason, dueAtMs: number, nowMs: number): SetpointHold | undefined => (
  nowMs < dueAtMs ? { kind: 'held', reason, dueAtMs } : undefined
);

/**
 * When the battery's last turn toward export happened, after sending
 * `setpointW` over `previous` (0 W when PELS sent nothing yet): now for a new
 * turn, the earlier one for a change on the same side, none after turning back.
 */
export const resolveExportTurnAtMs = (
  previous: Pick<SetpointInForce, 'setpointW' | 'exportTurnAtMs'> | undefined, setpointW: number, nowMs: number,
): number | undefined => {
  const previousW = previous?.setpointW ?? 0;
  if (turnsTowardExport(previousW, setpointW)) return nowMs;
  return turnsTowardImport(previousW, setpointW) ? undefined : previous?.exportTurnAtMs;
};

/** Whether the app's command spacing lets any command, a keep-alive included, go out now. */
export const isCommandSpacingMet = (
  inForce: Pick<SetpointInForce, 'lastCommandAtMs'>, pacing: BatteryCommandPacing, nowMs: number,
): boolean => pacing.kind !== 'paced' || nowMs >= inForce.lastCommandAtMs + pacing.minimumIntervalMs;

/** What holds any new setpoint back: the retry delay after a failed write, and the app's command spacing. */
const resolveWriteHold = (
  inForce: SetpointInForce, pacing: BatteryCommandPacing, nowMs: number,
): SetpointHold | undefined => (
  (inForce.failedSends > 0 ? heldUntil('retry_backoff', inForce.retryAtMs, nowMs) : undefined)
  ?? (pacing.kind === 'paced'
    ? heldUntil('spacing', inForce.lastCommandAtMs + pacing.minimumIntervalMs, nowMs) : undefined)
);

/** A setpoint within the tolerance of the one in force, on the same side of 0 W, is the same command. */
const isWithinTolerance = (inForce: SetpointInForce, setpointW: number): boolean => (
  Math.sign(setpointW) === Math.sign(inForce.setpointW)
  && Math.abs(setpointW - inForce.setpointW) < storageSetpointToleranceW(inForce.setpointW, inForce.stepW)
);

/**
 * What holds back a setpoint that raises grid import, beyond pacing: the
 * verdict on the one in force, and the dwell before turning back a battery
 * that just turned toward export. A write that never went out has nothing to
 * answer and turned nothing.
 */
const resolveRaiseHold = (inForce: SetpointInForce, setpointW: number, nowMs: number): SetpointHold => {
  if (!inForce.landed) return SEND;
  return (inForce.phase.kind === 'pending'
    ? heldUntil('answer', inForce.issuedAtMs + CONTROL_COMMAND_CONFIRMATION_MS, nowMs) : undefined)
    ?? (inForce.exportTurnAtMs !== undefined && turnsTowardImport(inForce.setpointW, setpointW)
      ? heldUntil('direction_dwell', inForce.exportTurnAtMs + DIRECTION_DWELL_MS, nowMs) : undefined)
    ?? SEND;
};

/**
 * Whether a decided setpoint that differs from the one in force goes out now
 * (the storage lane's **Holding back** and **Pacing**,
 * `lib/executor/batteryExecutor.ts`). A higher setpoint (PELS's sign) charges
 * more or discharges less: it raises grid import.
 */
export const resolveSetpointHold = (
  inForce: SetpointInForce,
  decision: Extract<StorageDecision, { kind: 'setpoint' }>,
  pacing: BatteryCommandPacing,
  nowMs: number,
): SetpointHold => {
  const { setpointW } = decision;
  // No later plan repeats it: a hold would drop it.
  if (decision.failClosed) return SEND;
  const writeHold = resolveWriteHold(inForce, pacing, nowMs);
  if (writeHold) return writeHold;
  const scheduled = inForce.scheduled || decision.scheduleAuthority !== undefined;
  if (!scheduled && isWithinTolerance(inForce, setpointW)) return WITHIN_TOLERANCE;
  if (setpointW < inForce.setpointW) return SEND;
  const paced = pacing.kind === 'paced'
    ? heldUntil('pacing', inForce.issuedAtMs + pacing.importRaisingIntervalMs, nowMs) : undefined;
  if (paced) return paced;
  return scheduled ? SEND : resolveRaiseHold(inForce, setpointW, nowMs);
};

/** The Auto command in force, as the own-mode lane recorded it. */
export type OwnModeInForce = {
  lastCommandAtMs: number;
  landed?: boolean;
  failedSends: number;
  retryAtMs: number;
  phase: { kind: 'pending' | 'done' };
};

/** What holds back leaving Auto for a setpoint that raises import: pacing, Auto's answer and the mode dwell. */
const resolveOwnModeRaiseHold = (
  inForce: OwnModeInForce, pacing: BatteryCommandPacing, nowMs: number,
): SetpointHold => (
  (pacing.kind === 'paced'
    ? heldUntil('pacing', inForce.lastCommandAtMs + pacing.importRaisingIntervalMs, nowMs) : undefined)
  ?? (inForce.landed === true && inForce.phase.kind === 'pending'
    ? heldUntil('answer', inForce.lastCommandAtMs + CONTROL_COMMAND_CONFIRMATION_MS, nowMs) : undefined)
  ?? heldUntil('mode_dwell', inForce.lastCommandAtMs + OWN_MODE_DWELL_MS, nowMs)
  ?? SEND
);

/**
 * Whether a setpoint may replace Auto now. Auto has no setpoint, so the
 * battery's own power, read after the Auto command, stands in for it: a
 * setpoint clearly below it lowers grid import and goes out after the retry delay and spacing, as a lower setpoint
 * does. One that raises import also waits for the pacing interval, the Auto
 * command's answer and the mode dwell. A price schedule's setpoint, or an exit
 * a peer's grid charge or sale waits for (`servesTrade`), keeps the trade's
 * timing, and a fail-closed one always goes out.
 */
export const resolveOwnModeExitHold = (
  inForce: OwnModeInForce,
  decision: Extract<StorageDecision, { kind: 'setpoint' }>,
  autoPowerW: number | undefined,
  servesTrade: boolean,
  pacing: BatteryCommandPacing,
  nowMs: number,
): SetpointHold => {
  if (decision.failClosed) return SEND;
  const writeHold = (inForce.failedSends > 0 ? heldUntil('retry_backoff', inForce.retryAtMs, nowMs) : undefined)
    ?? (pacing.kind === 'paced'
      ? heldUntil('spacing', inForce.lastCommandAtMs + pacing.minimumIntervalMs, nowMs) : undefined);
  if (writeHold) return writeHold;
  if (servesTrade || decision.scheduleAuthority !== undefined) return SEND;
  // A setpoint within tolerance of Auto's power changes nothing but the mode: it takes the dwell.
  if (autoPowerW !== undefined
    && decision.setpointW <= autoPowerW - storageSetpointToleranceW(autoPowerW, decision.stepW)) return SEND;
  return resolveOwnModeRaiseHold(inForce, pacing, nowMs);
};

/**
 * Whether Auto may replace the setpoint in force now: after the retry delay
 * and spacing, the setpoint's answer, and the mode dwell after PELS last left
 * Auto (`exitedAutoAtMs`).
 */
export const resolveOwnModeEntryHold = (
  inForce: SetpointInForce,
  exitedAutoAtMs: number | undefined,
  pacing: BatteryCommandPacing,
  nowMs: number,
): SetpointHold => resolveWriteHold(inForce, pacing, nowMs)
  ?? (inForce.landed && inForce.phase.kind === 'pending'
    ? heldUntil('answer', inForce.issuedAtMs + CONTROL_COMMAND_CONFIRMATION_MS, nowMs) : undefined)
  ?? (exitedAutoAtMs === undefined ? undefined : heldUntil('mode_dwell', exitedAutoAtMs + OWN_MODE_DWELL_MS, nowMs))
  ?? SEND;

/** Say that a decided setpoint is held back behind the one in force, and when it is due. */
export const logSetpointHeld = (
  device: { id: string; name: string },
  inForceSetpointW: number,
  decidedSetpointW: number,
  hold: Extract<SetpointHold, { kind: 'held' }>,
): void => {
  emitBatteryDebug({
    event: 'battery_storage_setpoint_paced',
    deviceId: device.id,
    deviceName: device.name,
    decidedSetpointW,
    inForceSetpointW,
    heldBy: hold.reason,
    nextCommandDueAtMs: hold.dueAtMs,
  });
};
