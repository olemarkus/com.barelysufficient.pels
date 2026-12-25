import type { DeviceLimitChange } from '../ports/deviceLimitEvents';
import type { PendingBinaryCommand } from '../ports/pendingBinaryCommand';
import { ActuationRecord } from './actuationRecord';
import type { PendingTargetCommandRead } from '../ports/pendingTargetCommand';
import type { ControlContestRecording } from '../ports/controlContest';

/**
 * Mutable records belong to execution; consumers receive PendingTargetCommandRead.
 * The waiting-log throttle is execution's own and never reaches planning.
 */
export type PendingTargetCommandState = {
  -readonly [Key in keyof PendingTargetCommandRead]: PendingTargetCommandRead[Key]
} & {
  lastWaitingLogAtMs?: number;
  /** Failed dispatches for this still-unconfirmed setpoint. */
  failedAttempts?: number;
  /** If the device reports this exact command, its applied limit event. */
  deviceLimitChange?: DeviceLimitChange;
};

/** One per home, shared by ordinary command materialization and its read projections. */
export class ExecutionState {
  readonly actuation = new ActuationRecord();
  /** Mutated only by the observer-owned pending-binary store. */
  readonly pendingBinaryCommands: Record<string, PendingBinaryCommand> = {};
  readonly pendingTargetCommands: Record<string, PendingTargetCommandState> = {};

  /** App-wide: every home's commands and confirmations feed the one record. */
  constructor(readonly controlContests: ControlContestRecording) {}

  hasPendingTargetCommands(): boolean {
    return Object.keys(this.pendingTargetCommands).length > 0;
  }

  /**
   * Whether a pending target command was last sent at least `minAgeMs` and less
   * than `maxAgeMs` ago. Measured from the latest send attempt, so a retry
   * starts the span again.
   */
  hasPendingTargetCommandSentBetween(minAgeMs: number, maxAgeMs: number): boolean {
    const nowMs = Date.now();
    return Object.values(this.pendingTargetCommands).some((pending) => {
      const ageMs = nowMs - pending.lastAttemptMs;
      return ageMs >= minAgeMs && ageMs < maxAgeMs;
    });
  }

  deletePendingTargetCommand(deviceId: string): void {
    delete this.pendingTargetCommands[deviceId];
  }
}
