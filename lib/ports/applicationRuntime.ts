import type { SnapshotRefreshOptions } from './snapshotRefresh';

/** Snapshot scheduling commands used by application consumers, independent of wiring. */
export type AppSnapshotControl = {
  hasPendingPostActuationRefresh(): boolean;
  startPeriodicSnapshotRefresh(): void;
  stop(): void;
  refreshTargetDevicesSnapshot(options?: SnapshotRefreshOptions): Promise<void>;
  schedulePostActuationRefresh(): void;
  scheduleTargetPowerProbeSettlement(dueAtMs: number): void;
  scheduleTargetPowerProbe(): void;
};
