/**
 * What a scheduled device snapshot refresh reads, as requested by its callers
 * and widened by the refresh scheduler (`lib/device/snapshotRefreshScheduler.ts`).
 */
export type SnapshotRefreshOptions = {
  fast?: boolean;
  targeted?: boolean;
  /** A report refresh reads these views without taking the scheduled confirmation. */
  reportedDeviceIds?: readonly string[];
  recordHomeyEnergySample?: boolean;
  emitFlowBackedRefresh?: boolean;
  /** Read only the devices PELS wrote since the last read (`SnapshotRefreshService`). */
  writtenDevicesOnly?: boolean;
};
