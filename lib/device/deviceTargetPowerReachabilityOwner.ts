import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { DeviceConfigurationRead } from '../ports/deviceConfigurationRead';
import type { DeviceConfiguration } from './deviceConfiguration';
import type { DueTargetPowerProbe } from './targetPowerProbeScheduler';
import type { MarkSteppedLoadDesiredStepIssuedParams } from '../ports/steppedCommand';
import type {
  CarOfferAnswer,
  ChargerConnectionRead,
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
  resolveEvTargetPowerConfirmedMaxPowerW,
  resolveEvTargetPowerPlannerProfile,
  resolveValidTargetPowerReachability,
  type DeviceTargetPowerConfigsWithReachability,
  type TargetPowerConfigWithReachability,
} from './targetPowerReachability';

/**
 * The earliest saved probe due among chargers PELS controls: present in the
 * device configuration, managed, and under capacity control. Scoped by the
 * saved target-power configs, so no device inventory scan is needed. A car's
 * next try above its own limit (`EvCarOfferLimits.dueRetries`) is a probe of
 * its charger too.
 */
export function findNextTargetPowerProbe(
  configs: DeviceTargetPowerConfigsWithReachability,
  configuration: Pick<DeviceConfiguration, 'ids'>,
  isManaged: (deviceId: string) => boolean,
  isCapacityControlEnabled: (deviceId: string) => boolean,
  carRetries: readonly DueTargetPowerProbe[],
): DueTargetPowerProbe | undefined {
  const targetPowerConfigs = Object.entries(configs);
  if (targetPowerConfigs.length === 0) return undefined;
  const eligibleDeviceIds = new Set(configuration.ids()
    .filter((deviceId) => isManaged(deviceId) && isCapacityControlEnabled(deviceId)));
  const probes = [
    ...targetPowerConfigs.flatMap(([deviceId, config]) => {
      const dueAtMs = resolveValidTargetPowerReachability(config)?.nextProbeAtMs;
      return dueAtMs === undefined ? [] : [{ deviceId, dueAtMs }];
    }),
    ...carRetries,
  ];
  let earliest: DueTargetPowerProbe | undefined;
  for (const probe of probes) {
    if (!eligibleDeviceIds.has(probe.deviceId)) continue;
    if (earliest === undefined || probe.dueAtMs < earliest.dueAtMs) earliest = probe;
  }
  return earliest;
}

/** The level as it stands, for the executor to arm the back-off a refused raise owes. */
const describeRefusedRaise = (
  config: TargetPowerConfigWithReachability,
  current: TargetPowerReachabilityState | undefined,
): TargetPowerObservedMaximum => {
  const level = buildTargetPowerReachabilityState(
    config, resolveEvTargetPowerConfirmedMaxPowerW(config), current?.probeFailureCount, current?.nextProbeAtMs,
  );
  return level ? { kind: 'refused_by_car', level } : { kind: 'not_above_maximum' };
};

/** A level the car took ends the back-off, as a probe that reached it does; a report alone keeps it. */
const buildRaisedLevel = (
  config: TargetPowerConfigWithReachability,
  planningPowerW: number,
  takenByCar: boolean,
  current: TargetPowerReachabilityState | undefined,
): TargetPowerReachabilityState | undefined => (takenByCar
  ? buildTargetPowerReachabilityState(config, planningPowerW)
  : buildTargetPowerReachabilityState(config, planningPowerW, current?.probeFailureCount, current?.nextProbeAtMs));

/**
 * Resolves saved EV evidence beside the device's authoritative confirmed ladder.
 * `onApplied` hears of each probe result the held config took. A level counts
 * as reached only once the charger reports it and its car took it
 * (`answerCarOffer`, the offer watch's verdict).
 */
export class DeviceTargetPowerReachabilityOwner implements TargetPowerReachabilityOwner {
  /** Per charger, the connection it was in when its probe back-off was last armed. */
  private readonly backOffConnectionAtMs = new Map<string, number | undefined>();

  constructor(
    private readonly getConfig: (deviceId: string) => TargetPowerConfigWithReachability | undefined,
    private readonly getConfiguration: (deviceId: string) => DeviceConfigurationRead | undefined,
    /** Holds and saves a charger's evidence; `undefined` removes it, leaving nothing learnt. */
    private readonly persist: (deviceId: string, reachability: TargetPowerReachabilityState | undefined) => boolean,
    private readonly onApplied: (deviceId: string) => void,
    private readonly answerCarOffer: (deviceId: string, nowMs: number) => CarOfferAnswer,
    private readonly readConnection: ChargerConnectionRead,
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
    const resolved = buildTargetPowerReachabilityState(
      config,
      reachability.maxReachedPowerW,
      reachability.probeFailureCount,
      reachability.nextProbeAtMs,
    );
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

  observeMaximum(deviceId: string, planningPowerW: number, nowMs: number): TargetPowerObservedMaximum {
    const config = this.activeConfig(deviceId);
    if (!isEvTargetPowerConfig(config)) return { kind: 'unconfigured' };
    // The level includes the top of the range a charger with nothing learnt holds.
    if (planningPowerW <= 0 || resolveEvTargetPowerConfirmedMaxPowerW(config) >= planningPowerW) {
      return { kind: 'not_above_maximum' };
    }
    const current = resolveValidTargetPowerReachability(config);
    const answer = this.answerCarOffer(deviceId, nowMs);
    if (answer.kind === 'settling' || answer.kind === 'unanswered') return { kind: 'waiting_for_car' };
    if (answer.kind === 'refused') return describeRefusedRaise(config, current);
    const next = buildRaisedLevel(config, planningPowerW, answer.kind === 'taken', current);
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
    if (this.activeConfig(deviceId) === undefined) return 'unconfigured';
    if (reachability.nextProbeAtMs !== undefined) {
      this.backOffConnectionAtMs.set(deviceId, this.readConnection(deviceId)?.atMs);
    }
    return this.persistEvidence(deviceId, reachability);
  }

  restore(
    deviceId: string, replaced: TargetPowerReachabilityState | undefined,
  ): 'saved' | 'unconfigured' | 'other_connection' | TargetPowerEvidenceNotSavedCause {
    if (this.activeConfig(deviceId) === undefined) return 'unconfigured';
    // A report from a later connection (a charger that sets its own current at
    // plug-in) does not answer the command the back-off was armed for.
    if (this.readConnection(deviceId)?.atMs !== this.backOffConnectionAtMs.get(deviceId)) return 'other_connection';
    if (replaced) return this.persistEvidence(deviceId, replaced);
    if (!this.getConfig(deviceId)) return 'no_saved_config';
    if (!this.persist(deviceId, undefined)) return 'write_failed';
    this.onApplied(deviceId);
    return 'saved';
  }

  readCarOfferAnswer(deviceId: string, nowMs: number): CarOfferAnswer {
    return this.answerCarOffer(deviceId, nowMs);
  }

  /**
   * The level above is retried at once on a plug-in after its back-off was
   * armed: the next car may take what the last one refused. A connection PELS
   * found already plugged in at start is the one the back-off may belong to.
   */
  observeConnection(deviceId: string): void {
    const connection = this.readConnection(deviceId);
    if (connection?.seen !== 'plug_in') return;
    if (this.backOffConnectionAtMs.has(deviceId)
      && this.backOffConnectionAtMs.get(deviceId) === connection.atMs) return;
    const config = this.activeConfig(deviceId);
    const current = isEvTargetPowerConfig(config) ? resolveValidTargetPowerReachability(config) : undefined;
    if (current?.nextProbeAtMs === undefined) return;
    this.backOffConnectionAtMs.set(deviceId, connection.atMs);
    const { nextProbeAtMs: _released, ...level } = current;
    this.persistEvidence(deviceId, { ...level, probeFailureCount: 0 });
  }

  resolveIssuedStepPowers(command: MarkSteppedLoadDesiredStepIssuedParams): IssuedTargetPowerStepPowers {
    const config = this.activeConfig(command.deviceId);
    const configuration = this.getConfiguration(command.deviceId);
    if (!isEvTargetPowerConfig(config) || configuration?.controlModel !== 'stepped_load') return {};
    const confirmedProfile = configuration.steppedLoadProfile;
    const profile = resolveEvTargetPowerPlannerProfile(config, confirmedProfile, command.issuedAtMs ?? Date.now());
    const desiredPowerW = profile.steps.find((step) => step.id === command.desiredStepId)?.planningPowerW;
    const confirmedMaxPowerW = Math.max(...confirmedProfile.steps.map((step) => step.planningPowerW));
    const isPrevious = (step: { id: string }): boolean => step.id === command.previousStepId;
    const previousPlanningPowerW = (profile.steps.find(isPrevious) ?? confirmedProfile.steps.find(isPrevious))
      ?.planningPowerW ?? 0;
    return {
      planningPowerW: desiredPowerW,
      previousPlanningPowerW,
      // Every step-up is judged: one above the level probes it, and one the
      // charger does not reach lowers the level to what the charger reports.
      ...(desiredPowerW !== undefined && desiredPowerW > previousPlanningPowerW
        ? { targetPowerProbeConfirmedMaxPowerW: confirmedMaxPowerW }
        : {}),
    };
  }
}
