import type { StorageSentSetpoint } from '../../packages/planner-types/src/planInputDevice';

const NONE: StorageSentSetpoint = { kind: 'none' };

/**
 * The setpoint each held battery's last dispatched write carried, and when it
 * was first sent. A re-send of the same setpoint (a keep-alive) keeps its
 * time: the battery already answered it. Forgotten with the claim.
 */
export class SentSetpoints {
  private readonly sent = new Map<string, Extract<StorageSentSetpoint, { kind: 'sent' }>>();

  note(deviceId: string, setpointW: number, nowMs: number): void {
    if (this.sent.get(deviceId)?.setpointW === setpointW) return;
    this.sent.set(deviceId, { kind: 'sent', setpointW, sentAtMs: nowMs });
  }

  read(deviceId: string): StorageSentSetpoint {
    return this.sent.get(deviceId) ?? NONE;
  }

  forget(deviceId: string): void {
    this.sent.delete(deviceId);
  }
}
