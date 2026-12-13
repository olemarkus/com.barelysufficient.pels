import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { MarkSteppedLoadDesiredStepIssuedParams } from './steppedCommand';

/** The device owner's accepted configuration for an EV reachability probe. */
export type TargetPowerProbeConfiguration =
  | { kind: 'unconfigured' }
  | { kind: 'unproven'; profileFingerprint: string }
  | { kind: 'proven'; profileFingerprint: string; reachability: TargetPowerReachabilityState };

export type IssuedTargetPowerStepPowers = Pick<MarkSteppedLoadDesiredStepIssuedParams,
  'planningPowerW' | 'previousPlanningPowerW' | 'targetPowerProbeConfirmedMaxPowerW'>;

/**
 * What became of a charger report offered as a new maximum. `not_saved` names
 * why a report above the proven maximum could not be kept: no saved
 * configuration to keep it on, a value off the saved ladder, or a failed write.
 */
export type TargetPowerObservedMaximum =
  | { kind: 'unconfigured' }
  | { kind: 'not_above_maximum' }
  | { kind: 'raised'; maxReachedPowerW: number }
  | { kind: 'not_saved'; cause: TargetPowerEvidenceNotSavedCause };

export type TargetPowerEvidenceNotSavedCause = 'no_saved_config' | 'off_saved_ladder' | 'write_failed';

/**
 * The owner's reachability facts for a diagnostics report: whether the owner
 * holds a saved configuration, the active profile, the evidence saved for it
 * and the evidence that counts for the active profile. `saved` without
 * `proven` is evidence the active profile no longer accepts.
 */
export type TargetPowerReachabilityDescription = {
  savedConfig: boolean;
} & (
  | { kind: 'unconfigured' }
  | {
    kind: 'configured';
    profileFingerprint: string;
    saved?: TargetPowerReachabilityState;
    proven?: TargetPowerReachabilityState;
  }
);

/** Configuration and evidence policy stay with the device owner; execution owns probe timing. */
export type TargetPowerReachabilityOwner = {
  readProbeConfiguration(deviceId: string): TargetPowerProbeConfiguration;
  observeMaximum(deviceId: string, planningPowerW: number): TargetPowerObservedMaximum;
  /** Saves probe evidence; anything but `saved` left the saved evidence as it was. */
  update(
    deviceId: string, reachability: TargetPowerReachabilityState,
  ): 'saved' | 'unconfigured' | TargetPowerEvidenceNotSavedCause;
  resolveIssuedStepPowers(command: MarkSteppedLoadDesiredStepIssuedParams): IssuedTargetPowerStepPowers;
};
