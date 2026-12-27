import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { CarLinkConnection } from './carLinkDiagnostics';
import type { MarkSteppedLoadDesiredStepIssuedParams } from './steppedCommand';

/** When a charger's current connection started, and how PELS saw it start; absent when it is not plugged in. */
export type ChargerConnectionRead = (chargerId: string) => CarLinkConnection | undefined;

/** The back-off after each failed probe of a charger's level or of a car's saved limit. */
const PROBE_RETRY_DELAYS_MS = [15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000] as const;

/** When the probe after `failureCount` failed tries is due: 15, 30, then every 60 minutes. */
export const resolveTargetPowerProbeRetryAtMs = (
  nowMs: number,
  failureCount: number,
): number => {
  const index = Math.min(Math.max(1, Math.trunc(failureCount)) - 1, PROBE_RETRY_DELAYS_MS.length - 1);
  // The ladder is a fixed const tuple and the index is clamped into it at both ends, so
  // the first rung is an unreachable rather than a substituted value.
  return nowMs + (PROBE_RETRY_DELAYS_MS[index] ?? PROBE_RETRY_DELAYS_MS[0]);
};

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
 * `waiting_for_car` holds the report until the car has answered the raise;
 * `refused_by_car` carries the level as it stands, for the executor to arm the
 * probe back-off on.
 */
export type TargetPowerObservedMaximum =
  | { kind: 'unconfigured' }
  | { kind: 'not_above_maximum' }
  | { kind: 'waiting_for_car' }
  | { kind: 'refused_by_car'; level: TargetPowerReachabilityState }
  | { kind: 'raised'; maxReachedPowerW: number }
  | { kind: 'not_saved'; cause: TargetPowerEvidenceNotSavedCause };

export type TargetPowerEvidenceNotSavedCause = 'no_saved_config' | 'off_saved_ladder' | 'write_failed';

/**
 * Whether the car on a charger takes the charger's present offer
 * (`EvOfferResponseWatch.answerOffer`). `no_verdict` is a charger that reports
 * no phase currents or no charging state, judged on its report alone.
 * `settling` holds the verdict until the car has had its time to answer;
 * `unanswered` is a charger with no car charging, or a car drawing clearly less
 * on the first offer of its connection, with no change of offer to judge it by.
 */
export type CarOfferAnswer =
  | { kind: 'no_verdict' }
  | { kind: 'taken' }
  | { kind: 'refused' }
  | { kind: 'unanswered' }
  | { kind: 'settling'; settlesAtMs: number };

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
  /** A report counts as a new maximum only once the car took it. */
  observeMaximum(deviceId: string, planningPowerW: number, nowMs: number): TargetPowerObservedMaximum;
  /** The offer watch's answer for the car on this charger. */
  readCarOfferAnswer(deviceId: string, nowMs: number): CarOfferAnswer;
  /** A new plug-in makes the retry of the level above due at once; the saved level stays. */
  observeConnection(deviceId: string): void;
  /** Saves probe evidence; anything but `saved` left the saved evidence as it was. */
  update(
    deviceId: string, reachability: TargetPowerReachabilityState,
  ): 'saved' | 'unconfigured' | TargetPowerEvidenceNotSavedCause;
  /**
   * Puts back the evidence a settle's verdict replaced, `undefined` being
   * nothing learnt, while the charger is in the connection that verdict's
   * back-off was armed in; anything but `saved` left the saved evidence as it was.
   */
  restore(
    deviceId: string, replaced: TargetPowerReachabilityState | undefined,
  ): 'saved' | 'unconfigured' | 'other_connection' | TargetPowerEvidenceNotSavedCause;
  resolveIssuedStepPowers(command: MarkSteppedLoadDesiredStepIssuedParams): IssuedTargetPowerStepPowers;
};
