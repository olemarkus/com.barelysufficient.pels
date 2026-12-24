import type { SteppedDeviceControl } from '../executor/steppedDeviceControl';
import type { DeviceControlProjection } from '../planInput/deviceControlProjection';
import type { TargetPowerReachabilityDescription } from '../ports/targetPowerReachabilityOwner';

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
