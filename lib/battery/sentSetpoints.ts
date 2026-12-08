import type { StorageSentSetpoint } from '../../packages/planner-types/src/planInputDevice';
import { storageSetpointToleranceW } from '../planContract/storageDecision';

const NONE: StorageSentSetpoint = { kind: 'none' };

/**
 * The setpoint each held battery's last dispatched write carried, and when it
 * was first sent. A re-send within the setpoint tolerance
 * (`storageSetpointToleranceW`), a keep-alive or a cover drifting with the
 * house, keeps its time: it is the same request, and the battery's time to
 * answer runs from the first. Forgotten with the claim.
 */
export class SentSetpoints {
  private readonly sent = new Map<string, Exclude<StorageSentSetpoint, { kind: 'none' }>>();

  note(deviceId: string, setpointW: number, nowMs: number): void {
    const previous = this.sent.get(deviceId);
    const sameRequest = previous?.kind === 'sent'
      && Math.abs(setpointW - previous.setpointW) <= storageSetpointToleranceW(previous.setpointW, 0);
    this.sent.set(deviceId, { kind: 'sent', setpointW, sentAtMs: sameRequest ? previous.sentAtMs : nowMs });
  }

  noteOwnMode(deviceId: string, sentAtMs: number): void {
    this.sent.set(deviceId, { kind: 'own_mode', sentAtMs });
  }

  read(deviceId: string): StorageSentSetpoint {
    return this.sent.get(deviceId) ?? NONE;
  }

  forget(deviceId: string): void {
    this.sent.delete(deviceId);
  }
}
