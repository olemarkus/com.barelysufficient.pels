import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { DeviceConfigurationRead } from '../ports/deviceConfigurationRead';
import type { DeviceConfiguration } from './deviceConfiguration';
import type { DueTargetPowerProbe } from './targetPowerProbeScheduler';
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
  type DeviceTargetPowerConfigsWithReachability,
  type TargetPowerConfigWithReachability,
} from './targetPowerReachability';

/**
 * The earliest saved probe due among chargers PELS controls: present in the
 * device configuration, managed, and under capacity control. Scoped by the
 * saved target-power configs, so no device inventory scan is needed.
 */
export function findNextTargetPowerProbe(
  configs: DeviceTargetPowerConfigsWithReachability,
  configuration: Pick<DeviceConfiguration, 'ids'>,
  isManaged: (deviceId: string) => boolean,
  isCapacityControlEnabled: (deviceId: string) => boolean,
): DueTargetPowerProbe | undefined {
  const targetPowerConfigs = Object.entries(configs);
  if (targetPowerConfigs.length === 0) return undefined;
  const eligibleDeviceIds = new Set(configuration.ids()
    .filter((deviceId) => isManaged(deviceId) && isCapacityControlEnabled(deviceId)));
  let earliest: DueTargetPowerProbe | undefined;
  for (const [deviceId, config] of targetPowerConfigs) {
    if (!eligibleDeviceIds.has(deviceId)) continue;
    const dueAtMs = resolveValidTargetPowerReachability(config)?.nextProbeAtMs;
    if (dueAtMs !== undefined && (earliest === undefined || dueAtMs < earliest.dueAtMs)) {
      earliest = { deviceId, dueAtMs };
    }
  }
  return earliest;
}

/**
 * Resolves saved EV evidence beside the device's authoritative confirmed ladder.
 * `onApplied` hears of each probe result the held config took.
 */
export class DeviceTargetPowerReachabilityOwner implements TargetPowerReachabilityOwner {
  constructor(
    private readonly getConfig: (deviceId: string) => TargetPowerConfigWithReachability | undefined,
    private readonly getConfiguration: (deviceId: string) => DeviceConfigurationRead | undefined,
    private readonly persist: (deviceId: string, reachability: TargetPowerReachabilityState) => boolean,
    private readonly onApplied: (deviceId: string) => void,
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
    if (!this.persist(deviceId, resolved)) return 'write_failed';
    this.onApplied(deviceId);
    return 'saved';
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
