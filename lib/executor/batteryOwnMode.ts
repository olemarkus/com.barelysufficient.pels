import type { Actuator } from '../actuator/deviceActuator';
import { getLogger } from '../logging/logger';
import type { StorageDecidedDevice } from '../planContract/storageDecision';
import type { BatteryControlOwner, BatteryLeverRead, BatteryOwnModeOutcome } from '../ports/batteryControlOwner';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../ports/controlCommandConfirmation';
import { normalizeError } from '../utils/errorUtils';
import { isCommandSpacingMet, resolveOwnModeEntryHold } from './batteryCommandHold';
import type {
  OwnModeCommandRecord, OwnModeExit, SetpointCommandRecord, StorageCommandRecord,
} from './batteryCommandRecord';
import { afterFailedSend, isResendDue, NO_FAILED_SEND, sendRetry } from './batteryCommandRetry';

const logger = getLogger('executor/battery');
type Lever = Extract<BatteryLeverRead, { kind: 'setpoint' }>;

/** Converges native balancing while the battery owner retains the claim. */
export class BatteryOwnMode {
  constructor(
    private readonly owner: BatteryControlOwner,
    private readonly actuator: Actuator,
    private readonly commands: Map<string, StorageCommandRecord>,
  ) {}

  hasDrift(deviceId: string, control: Lever, nowMs: number): boolean {
    if (!control.ownModeBalancesMeter) return false;
    const record = this.commands.get(deviceId);
    if (record === undefined) return true;
    if (!isCommandSpacingMet(record, control.pacing, nowMs)) return false;
    if (record.kind === 'setpoint') {
      return resolveOwnModeEntryHold(record, record.ownModeExit?.sentAtMs, control.pacing, nowMs).kind === 'send';
    }
    const settled = this.settle(deviceId, record, control, nowMs);
    if (settled.phase.kind === 'pending') return nowMs >= settled.retryAtMs;
    const observation = control.ownMode;
    return observation !== undefined && observation.mode !== 'auto' && observation.mode !== 'unknown'
      && observation.observedAtMs > Math.max(settled.phase.observedAtMs, settled.lastCommandAtMs);
  }

  settle(deviceId: string, record: OwnModeCommandRecord, control: Lever, nowMs: number): OwnModeCommandRecord {
    const observation = control.ownMode;
    const deadline = record.lastCommandAtMs + CONTROL_COMMAND_CONFIRMATION_MS;
    if (record.phase.kind === 'done') {
      return observation?.mode === 'auto' && observation.observedAtMs > record.phase.observedAtMs
        ? this.recordConfirmed(deviceId, record.lastCommandAtMs, observation.observedAtMs) : record;
    }
    // A successful Auto action may restore the value before Homey ever
    // reported the intervening Passive action. Homey dates changes, not polls.
    if (observation?.mode === 'auto' && (observation.observedAtMs > record.lastCommandAtMs
      || (record.landed && nowMs >= deadline && observation.observedAtMs === record.autoBeforeSendAtMs))) {
      const done = this.recordConfirmed(deviceId, record.lastCommandAtMs, observation.observedAtMs);
      logger.info({
        event: 'battery_storage_own_mode_confirmed', deviceId, elapsedMs: nowMs - record.lastCommandAtMs,
      });
      return done;
    }
    if (!record.landed || record.retryAtMs !== Infinity || nowMs < deadline) return record;
    const failed = { ...record, ...afterFailedSend(record, deadline) };
    this.commands.set(deviceId, failed);
    logger.info({ event: 'battery_storage_own_mode_unconfirmed', deviceId });
    return failed;
  }

  async send(device: StorageDecidedDevice, control: Lever): Promise<boolean> {
    const previous = this.commands.get(device.id);
    // A still-visible Auto report from before a Passive write cannot adopt Auto.
    const afterMs = Math.max(previous?.lastCommandAtMs ?? -Infinity,
      control.sent.kind === 'sent' ? control.sent.sentAtMs : -Infinity);
    const priorRetry = previous?.kind === 'own_mode' && previous.phase.kind === 'pending' ? previous : undefined;
    let attempt: OwnModeCommandRecord | undefined;
    try {
      const outcome = await this.owner.dispatchOwnMode(device.id, afterMs, async (binding) => {
        attempt = {
          kind: 'own_mode', lastCommandAtMs: Date.now(), phase: { kind: 'pending' }, ...sendRetry(priorRetry),
          autoBeforeSendAtMs: control.ownMode?.mode === 'auto' ? control.ownMode.observedAtMs : undefined,
        };
        this.commands.set(device.id, attempt);
        const sent = await this.actuator.apply({ kind: 'storage_own_mode', deviceId: device.id, control: binding });
        return sent.requested && sent.kind === 'storage_own_mode' ? 'sent' : 'skipped';
      });
      return this.recordOutcome(device, outcome, previous, attempt, afterMs);
    } catch (error) {
      if (attempt !== undefined && this.commands.get(device.id) === attempt) {
        this.commands.set(device.id, { ...attempt, ...afterFailedSend(attempt, Date.now()) });
      }
      logger.warn({
        event: 'battery_storage_own_mode_failed', deviceId: device.id, deviceName: device.name,
        err: normalizeError(error),
      });
      return false;
    }
  }

  /** Did this new setpoint replace a native balancing command or a reported Auto state? */
  leavingNativeMode(deviceId: string, control: Lever): boolean {
    const record = this.commands.get(deviceId);
    return record?.kind === 'own_mode' || (control.ownModeBalancesMeter && (control.sent.kind === 'own_mode'
      || (control.ownMode?.mode === 'auto'
        && control.ownMode.observedAtMs > (record?.lastCommandAtMs ?? -Infinity))));
  }

  recordExit(deviceId: string, control: Lever, sentAtMs: number): OwnModeExit | undefined {
    if (!this.leavingNativeMode(deviceId, control)) return undefined;
    const previousPassiveAtMs = control.ownMode?.mode === 'passive' ? control.ownMode.observedAtMs : undefined;
    return { sentAtMs, previousPassiveAtMs };
  }

  /** Native power is not evidence for a Passive setpoint, including during the exit. */
  canVerifySetpoint(deviceId: string, record: SetpointCommandRecord, control: Lever): boolean {
    return !this.leavingNativeMode(deviceId, control) && !this.awaitingPassive(record, control);
  }

  /** Delay a deliberate grid charge or sale until claimed Auto peers have left Auto. */
  hasBlockingPeers(device: StorageDecidedDevice, peers: readonly StorageDecidedDevice[]): boolean {
    const decision = device.storageDecision;
    if (decision.kind !== 'setpoint' || decision.requiresPassivePeers !== true) return false;
    if (decision.setpointW === 0) return false;
    const claimed = new Set(this.owner.readClaimedOwnModeDeviceIds());
    const candidates = new Set([...peers.map((peer) => peer.id), ...this.commands.keys(), ...claimed]);
    return [...candidates].some((id) => id !== device.id && this.peerStillBalancing(id, claimed.has(id)));
  }

  /** Whether another battery's grid charge or sale waits for every claimed battery to leave Auto. */
  hasPendingPeerTrade(device: StorageDecidedDevice, peers: readonly StorageDecidedDevice[]): boolean {
    return peers.some(({ id, storageDecision: decision }) => id !== device.id && decision.kind === 'setpoint'
      && decision.requiresPassivePeers === true && decision.setpointW !== 0);
  }

  /** Auto and its exit preparation only observe write spacing, not direction dwell. */
  transitionReady(record: StorageCommandRecord, control: Lever, nowMs: number): boolean {
    return isCommandSpacingMet(record, control.pacing, nowMs)
      && (record.kind === 'own_mode' || record.failedSends === 0 || nowMs >= record.retryAtMs);
  }

  /** A blocked trade leaves Auto or stops its own setpoint, then waits at zero. */
  prepareBlockedTrade(deviceId: string, control: Lever, nowMs: number): boolean {
    if (this.leavingNativeMode(deviceId, control)) return true;
    const record = this.commands.get(deviceId);
    if (record?.kind === 'setpoint' && record.setpointW !== 0) return true;
    if (control.sent.kind === 'sent' && control.sent.setpointW !== 0) return true;
    return record?.kind === 'setpoint' && record.ownModeExitPreparation === true
      && isResendDue(record, control.keepAliveFor, nowMs) && isCommandSpacingMet(record, control.pacing, nowMs);
  }

  shouldPauseTrade(device: StorageDecidedDevice, control: Lever, peers: readonly StorageDecidedDevice[]): boolean {
    return this.hasBlockingPeers(device, peers) && this.prepareBlockedTrade(device.id, control, Date.now());
  }

  /** Retain the native command or exit even while this claimed peer is unreadable. */
  retainUnreadRecord(deviceId: string, record: StorageCommandRecord): boolean {
    return (record.kind === 'own_mode' || record.ownModeExit !== undefined)
      && this.owner.readStorageClaimHeld(deviceId) === true;
  }

  private peerStillBalancing(deviceId: string, retainedClaim: boolean): boolean {
    const record = this.commands.get(deviceId);
    const control = this.owner.readControl(deviceId);
    if (control.kind === 'none') {
      return retainedClaim || (record !== undefined && this.retainUnreadRecord(deviceId, record));
    }
    if (!control.claimHeld || !control.ownModeBalancesMeter) return false;
    if (this.leavingNativeMode(deviceId, control) || control.ownMode?.mode === 'auto') return true;
    return record?.kind === 'setpoint' && this.awaitingPassive(record, control);
  }

  private awaitingPassive(record: SetpointCommandRecord, control: Lever): boolean {
    if (record.ownModeExit === undefined) return false;
    // The last known report may still predate our exit from native balancing.
    const observation = control.ownMode;
    const { sentAtMs, previousPassiveAtMs } = record.ownModeExit;
    if (observation?.mode !== 'passive') return true;
    if (observation.observedAtMs > sentAtMs) return false;
    // If the Auto change was not observed, the successful exit may leave
    // Homey's last Passive timestamp intact even though it took the command.
    return !(record.landed && observation.observedAtMs === previousPassiveAtMs
      && Date.now() >= sentAtMs + CONTROL_COMMAND_CONFIRMATION_MS);
  }

  private recordOutcome(
    device: StorageDecidedDevice,
    outcome: BatteryOwnModeOutcome,
    previous: StorageCommandRecord | undefined,
    attempt: OwnModeCommandRecord | undefined,
    afterMs: number,
  ): boolean {
    if (outcome.status === 'refused') {
      logger.info({
        event: 'battery_storage_claim_refused', deviceId: device.id, deviceName: device.name, reason: outcome.reason,
      });
      return false;
    }
    if (outcome.result === 'already_auto') {
      this.recordConfirmed(device.id, afterMs, outcome.observedAtMs);
      return false;
    }
    if (outcome.result === 'skipped') {
      if (previous === undefined) this.commands.delete(device.id);
      else this.commands.set(device.id, previous);
      return false;
    }
    if (attempt !== undefined && this.commands.get(device.id) === attempt) {
      this.commands.set(device.id, { ...attempt, landed: true });
    }
    this.owner.priceTrade?.resetBuy(device.id);
    logger.info({ event: 'battery_storage_own_mode_sent', deviceId: device.id, deviceName: device.name });
    return true;
  }

  private recordConfirmed(deviceId: string, lastCommandAtMs: number, observedAtMs: number): OwnModeCommandRecord {
    const record: OwnModeCommandRecord = {
      kind: 'own_mode', lastCommandAtMs, phase: { kind: 'done', observedAtMs }, ...NO_FAILED_SEND,
    };
    this.commands.set(deviceId, record);
    return record;
  }
}
