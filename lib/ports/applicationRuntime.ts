import type { SteppedDeviceControl } from '../executor/steppedDeviceControl';
import type { DeviceControlProjection } from '../planInput/deviceControlProjection';
import type { SnapshotRefreshOptions } from '../device/snapshotRefreshScheduler';
import type { TargetPowerReachabilityDescription } from './targetPowerReachabilityOwner';

/** The existing device-control collaborators exposed at the application boundary. */
export type DeviceControlHelpers = Pick<SteppedDeviceControl,
  | 'getSteppedLoadProfile'
  | 'getSteppedLoadCommandSession'
  | 'markSteppedLoadDesiredStepIssued'
  | 'trackFlowStepAttempt'
  | 'hasPendingTargetPowerProbe'
  | 'reconcileTargetPowerReachability'
  | 'reportSteppedLoadActualStep'
> & Pick<DeviceControlProjection,
  | 'decorateTargetSnapshotList'
  | 'getLifecycleFallbackDevice'
  | 'getRuntimeControlDevice'
> & {
  /** The reachability owner's learned-maximum facts for a diagnostics report. */
  describeTargetPowerReachability(deviceId: string): TargetPowerReachabilityDescription;
};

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
