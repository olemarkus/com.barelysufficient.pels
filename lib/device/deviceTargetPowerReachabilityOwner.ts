import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { DeviceConfigurationRead } from '../ports/deviceConfigurationRead';
import type { MarkSteppedLoadDesiredStepIssuedParams } from '../ports/steppedCommand';
import type {
  IssuedTargetPowerStepPowers,
  TargetPowerEvidenceNotSavedCause,
  TargetPowerObservedMaximum,
  TargetPowerProbeConfiguration,
  TargetPowerReachabilityDescription,
  TargetPowerReachabilityOwner,
} from '../ports/targetPowerReachabilityOwner';
import {
  buildEvTargetPowerProfileFingerprint,
  buildTargetPowerReachabilityState,
  isEvTargetPowerConfig,
  resolveEvTargetPowerPlannerProfile,
  resolveValidTargetPowerReachability,
  type TargetPowerConfigWithReachability,
} from './targetPowerReachability';

/** Resolves saved EV evidence beside the device's authoritative confirmed ladder. */
export class DeviceTargetPowerReachabilityOwner implements TargetPowerReachabilityOwner {
  constructor(
    private readonly getConfig: (deviceId: string) => TargetPowerConfigWithReachability | undefined,
    private readonly getConfiguration: (deviceId: string) => DeviceConfigurationRead | undefined,
    private readonly persist: (deviceId: string, reachability: TargetPowerReachabilityState) => boolean,
  ) {}

  private activeConfig(deviceId: string): TargetPowerConfigWithReachability | undefined {
    const effective = this.getConfiguration(deviceId)?.targetPowerConfig;
    if (!isEvTargetPowerConfig(effective)) return undefined;
    const saved = this.getConfig(deviceId);
    return { ...saved, ...effective };
  }

  private persistEvidence(
    deviceId: string,
    reachability: TargetPowerReachabilityState,
  ): 'saved' | TargetPowerEvidenceNotSavedCause {
    const config = this.getConfig(deviceId);
    if (!config) return 'no_saved_config';
    const resolved = buildTargetPowerReachabilityState({
      config,
      maxReachedPowerW: reachability.maxReachedPowerW,
      probeFailureCount: reachability.probeFailureCount,
      nextProbeAtMs: reachability.nextProbeAtMs,
    });
    if (!resolved) return 'off_saved_ladder';
    return this.persist(deviceId, resolved) ? 'saved' : 'write_failed';
  }

  describe(deviceId: string): TargetPowerReachabilityDescription {
    const saved = this.getConfig(deviceId);
    const config = this.activeConfig(deviceId);
    if (!isEvTargetPowerConfig(config)) return { kind: 'unconfigured', savedConfig: saved !== undefined };
    const proven = resolveValidTargetPowerReachability(config);
    return {
      kind: 'configured',
      savedConfig: saved !== undefined,
      profileFingerprint: buildEvTargetPowerProfileFingerprint(config),
      ...(saved?.reachability ? { saved: saved.reachability } : {}),
      ...(proven ? { proven } : {}),
    };
  }

  readProbeConfiguration(deviceId: string): TargetPowerProbeConfiguration {
    const config = this.activeConfig(deviceId);
    if (!isEvTargetPowerConfig(config)) return { kind: 'unconfigured' };
    const profileFingerprint = buildEvTargetPowerProfileFingerprint(config);
    const reachability = resolveValidTargetPowerReachability(config);
    return reachability
      ? { kind: 'proven', profileFingerprint, reachability }
      : { kind: 'unproven', profileFingerprint };
  }

  observeMaximum(deviceId: string, planningPowerW: number): TargetPowerObservedMaximum {
    const config = this.activeConfig(deviceId);
    if (!isEvTargetPowerConfig(config)) return { kind: 'unconfigured' };
    const current = resolveValidTargetPowerReachability(config);
    if (planningPowerW <= 0 || (current && current.maxReachedPowerW >= planningPowerW)) {
      return { kind: 'not_above_maximum' };
    }
    const next = buildTargetPowerReachabilityState({
      config,
      maxReachedPowerW: planningPowerW,
      probeFailureCount: current?.probeFailureCount,
      nextProbeAtMs: current?.nextProbeAtMs,
    });
    // A report off the active ladder is not a new maximum.
    if (!next) return { kind: 'not_above_maximum' };
    const outcome = this.persistEvidence(deviceId, next);
    return outcome === 'saved'
      ? { kind: 'raised', maxReachedPowerW: next.maxReachedPowerW }
      : { kind: 'not_saved', cause: outcome };
  }

  update(
    deviceId: string, reachability: TargetPowerReachabilityState,
  ): 'saved' | 'unconfigured' | TargetPowerEvidenceNotSavedCause {
    return this.activeConfig(deviceId) === undefined ? 'unconfigured' : this.persistEvidence(deviceId, reachability);
  }

  resolveIssuedStepPowers(command: MarkSteppedLoadDesiredStepIssuedParams): IssuedTargetPowerStepPowers {
    const config = this.activeConfig(command.deviceId);
    const configuration = this.getConfiguration(command.deviceId);
    if (!isEvTargetPowerConfig(config) || configuration?.controlModel !== 'stepped_load') return {};
    const confirmedProfile = configuration.steppedLoadProfile;
    const profile = resolveEvTargetPowerPlannerProfile({
      config,
      confirmedProfile,
      nowMs: command.issuedAtMs ?? Date.now(),
    });
    const desiredPowerW = profile.steps.find((step) => step.id === command.desiredStepId)?.planningPowerW;
    const confirmedMaxPowerW = Math.max(...confirmedProfile.steps.map((step) => step.planningPowerW));
    return {
      planningPowerW: desiredPowerW,
      previousPlanningPowerW: profile.steps.find((step) => step.id === command.previousStepId)?.planningPowerW ?? 0,
      ...(desiredPowerW !== undefined && desiredPowerW > confirmedMaxPowerW
        ? { targetPowerProbeConfirmedMaxPowerW: confirmedMaxPowerW }
        : {}),
    };
  }
}
