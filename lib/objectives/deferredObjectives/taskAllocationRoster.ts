import type { ObjectiveDeviceInput } from '../types';

// Retain the existing one-hour policy for accepted roster absence. An unavailable
// inventory entry still has to pass objective admission; transport owns failed reads.
export const ELIGIBILITY_ABANDON_GRACE_MS = 60 * 60 * 1000;

/** A captured eligibility read; it cannot advance grace or observe a preview candidate. */
export type TaskAllocationRosterSnapshot = {
  readonly shouldReserveMissingDevice: (deviceId: string, hasPersistedCommitment: boolean) => boolean;
};

/** Presence after the transport boundary's accepted snapshot and objective admission. */
export class TaskAllocationRoster {
  private readonly restartGraceEndsAtMs: number;
  private readonly lastSeenAtMsByDeviceId = new Map<string, number>();

  constructor(getNow: () => Date) {
    // One conservative restart allowance for persisted commitments, independent
    // of when or how often a preview is opened.
    this.restartGraceEndsAtMs = getNow().getTime() + ELIGIBILITY_ABANDON_GRACE_MS;
  }

  public observe(
    devices: readonly ObjectiveDeviceInput[],
    nowMs: number,
    /**
     * Durably out of the main planning lane (separately-metered home, or not
     * managed by PELS). Such a device is purged from the roster outright rather
     * than aged through the missing-device grace: the grace exists for a device
     * that should be here and briefly is not, and neither exclusion is that.
     */
    isDeviceExcluded: (deviceId: string) => boolean,
  ): void {
    for (const deviceId of this.lastSeenAtMsByDeviceId.keys()) {
      if (isDeviceExcluded(deviceId)) this.lastSeenAtMsByDeviceId.delete(deviceId);
    }
    for (const { id } of devices) {
      if (!isDeviceExcluded(id)) this.lastSeenAtMsByDeviceId.set(id, nowMs);
    }
  }

  public retainObjectiveDeviceIds(deviceIds: ReadonlySet<string>): void {
    for (const deviceId of this.lastSeenAtMsByDeviceId.keys()) {
      if (!deviceIds.has(deviceId)) this.lastSeenAtMsByDeviceId.delete(deviceId);
    }
  }

  public read(nowMs: number): TaskAllocationRosterSnapshot {
    // A preview can see a disappearance before the next live update. The last
    // accepted presence is already its grace baseline; reading never starts one.
    const lastSeenById = new Map(this.lastSeenAtMsByDeviceId);
    const inRestartGrace = nowMs < this.restartGraceEndsAtMs;
    return {
      shouldReserveMissingDevice: (deviceId, hasPersistedCommitment) => {
        const lastSeenAtMs = lastSeenById.get(deviceId);
        return lastSeenAtMs === undefined
          ? hasPersistedCommitment && inRestartGrace
          : nowMs - lastSeenAtMs < ELIGIBILITY_ABANDON_GRACE_MS;
      },
    };
  }
}
