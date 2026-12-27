import type { ReportedStepObservedProbe, TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { Logger as PinoLogger } from '../logging/logger';
import {
  ACKNOWLEDGED_COMMAND_SETTLE_MS, CONTROL_COMMAND_CONFIRMATION_MS,
} from '../ports/controlCommandConfirmation';
import type {
  TargetPowerObservedMaximum, TargetPowerProbeConfiguration, TargetPowerReachabilityOwner,
} from '../ports/targetPowerReachabilityOwner';
import type { MarkSteppedLoadDesiredStepIssuedParams } from '../ports/steppedCommand';
import type { SteppedCommandStore } from './steppedCommandStore';
import { armTargetPowerProbeBackOff, resolveTargetPowerReachabilityTransition } from './targetPowerReachability';
import type { SteppedLoadDesiredRuntimeState } from './steppedCommandState';

type TargetPowerExactObservation = { planningPowerW: number; observedAtMs: number };

type IssuedTargetPowerDesired = SteppedLoadDesiredRuntimeState & {
  planningPowerW: number;
  targetPowerProbeConfirmedMaxPowerW: number;
  targetPowerProbeStartedAtMs: number;
};

const isIssuedTargetPowerProbe = (
  desired: SteppedLoadDesiredRuntimeState | undefined,
): desired is IssuedTargetPowerDesired => desired !== undefined
  && desired.planningPowerW !== undefined && desired.planningPowerW > 0
  && desired.targetPowerProbeConfirmedMaxPowerW !== undefined && desired.targetPowerProbeStartedAtMs !== undefined;

/**
 * A settle's verdict that the charger did not reach a step: the step's power,
 * the evidence the verdict replaced (absent: nothing learnt) and the evidence
 * it saved. Held in memory until the charger reports the step after all, the
 * evidence changes, or the next step-up is judged.
 */
type ChargerVerdict = {
  requestedPowerW: number;
  replaced?: TargetPowerReachabilityState;
  saved: TargetPowerReachabilityState;
};

const isSameEvidence = (a: TargetPowerReachabilityState, b: TargetPowerReachabilityState): boolean => (
  a.maxReachedPowerW === b.maxReachedPowerW && a.probeFailureCount === b.probeFailureCount
  && a.nextProbeAtMs === b.nextProbeAtMs
);

type ReachabilityDevice = Pick<import('./executorDeviceRead').ExecutorDeviceRead, 'id' | 'name'>
  & ReportedStepObservedProbe;

/**
 * The executor joins admitted commands and exact observations; it never chooses a control profile.
 * Every way a command or report leaves the learned maximum where it was is logged once per change,
 * so a report shows why a charger that ran higher is still planned at its old maximum.
 */
export class TargetPowerCommandLifecycle {
  /** Per device, the last unarmed probe and unsaved maximum logged; each logs again only when it changes. */
  private readonly loggedProbeNotArmed = new Map<string, string>();
  private readonly loggedMaximumNotSaved = new Map<string, string>();
  private readonly chargerVerdicts = new Map<string, ChargerVerdict>();

  constructor(
    private readonly store: SteppedCommandStore,
    private readonly owner: TargetPowerReachabilityOwner,
    private readonly scheduleSettlement: (dueAtMs: number) => void,
    private readonly structuredLog: PinoLogger,
  ) {}

  markDesiredStepIssued(command: MarkSteppedLoadDesiredStepIssuedParams): void {
    const powers = this.owner.resolveIssuedStepPowers(command);
    const { targetPowerProbeConfirmedMaxPowerW: _armsTheProbe, ...planningPowers } = powers;
    this.store.markDesiredStepIssued({
      deviceId: command.deviceId,
      desiredStepId: command.desiredStepId,
      previousStepId: command.previousStepId,
      issuedAtMs: command.issuedAtMs,
      confirmationPolicy: command.confirmationPolicy,
      currentActionReceipt: command.currentActionReceipt,
      ...(command.unacknowledged === true ? planningPowers : powers),
    });
    this.logProbeNotArmed(command, powers);
    if (powers.targetPowerProbeConfirmedMaxPowerW !== undefined) this.chargerVerdicts.delete(command.deviceId);
    const desired = this.store.getDesired(command.deviceId);
    if (desired?.targetPowerProbeConfirmedMaxPowerW !== undefined
      && desired.targetPowerProbeStartedAtMs !== undefined) {
      this.scheduleSettlement(desired.targetPowerProbeStartedAtMs + CONTROL_COMMAND_CONFIRMATION_MS);
    }
  }

  private logProbeNotArmed(
    command: MarkSteppedLoadDesiredStepIssuedParams,
    powers: ReturnType<TargetPowerReachabilityOwner['resolveIssuedStepPowers']>,
  ): void {
    if (command.unacknowledged !== true || powers.targetPowerProbeConfirmedMaxPowerW === undefined
      || (powers.planningPowerW ?? 0) <= powers.targetPowerProbeConfirmedMaxPowerW) {
      this.loggedProbeNotArmed.delete(command.deviceId);
      return;
    }
    const key = `${command.desiredStepId}:${powers.targetPowerProbeConfirmedMaxPowerW}`;
    if (this.loggedProbeNotArmed.get(command.deviceId) === key) return;
    this.loggedProbeNotArmed.set(command.deviceId, key);
    // An unacknowledged write cannot prove a rung: only a later report at or above it raises the maximum.
    this.structuredLog.info({
      event: 'target_power_probe_not_armed', reason: 'unacknowledged', deviceId: command.deviceId,
      requestedStepId: command.desiredStepId, requestedPowerW: powers.planningPowerW,
      confirmedMaxPowerW: powers.targetPowerProbeConfirmedMaxPowerW,
    });
  }

  private retireCommandSession(
    device: ReachabilityDevice,
    reason: 'unconfigured' | 'ladder_changed',
    desired: SteppedLoadDesiredRuntimeState,
    ladderPowerW?: number,
  ): void {
    this.store.clearCommandSession(device.id);
    this.structuredLog.info({
      event: 'target_power_command_session_retired', reason, deviceId: device.id, deviceName: device.name,
      requestedStepId: desired.stepId, requestedPowerW: desired.planningPowerW,
      ...(ladderPowerW !== undefined ? { ladderPowerW } : {}),
    });
  }

  private logObservedMaximum(
    device: ReachabilityDevice,
    observation: TargetPowerExactObservation,
    outcome: TargetPowerObservedMaximum,
  ): void {
    if (outcome.kind === 'raised') {
      this.loggedMaximumNotSaved.delete(device.id);
      this.structuredLog.info({ event: 'target_power_reachability_raised', source: 'report', deviceId: device.id,
        deviceName: device.name, observedPowerW: observation.planningPowerW,
        maxReachedPowerW: outcome.maxReachedPowerW });
      return;
    }
    if (outcome.kind !== 'not_saved') return;
    const key = `${outcome.cause}:${observation.planningPowerW}`;
    if (this.loggedMaximumNotSaved.get(device.id) === key) return;
    this.loggedMaximumNotSaved.set(device.id, key);
    this.structuredLog.warn({ event: 'target_power_reachability_not_saved', cause: outcome.cause,
      source: 'report', deviceId: device.id, deviceName: device.name, observedPowerW: observation.planningPowerW,
      observedAtMs: observation.observedAtMs });
  }

  reconcile(devices: readonly ReachabilityDevice[], nowMs: number): void {
    for (const device of devices) this.reconcileDevice(device, nowMs);
  }

  private reconcileDevice(device: ReachabilityDevice, nowMs: number): void {
    const configuration = this.owner.readProbeConfiguration(device.id);
    const desired = this.store.getDesired(device.id);
    // Acknowledged probes and unacknowledged EV writes alike carry planning watts;
    // both are retired here when the planner's ladder no longer represents them.
    if (configuration.kind === 'unconfigured') {
      if (desired?.planningPowerW !== undefined) this.retireCommandSession(device, 'unconfigured', desired);
      return;
    }
    this.owner.observeConnection(device.id);
    const evidence = device.reportedStepPowerW !== undefined && device.reportedStepObservedAtMs !== undefined
      ? { planningPowerW: device.reportedStepPowerW, observedAtMs: device.reportedStepObservedAtMs }
      : undefined;
    if (desired?.planningPowerW !== undefined) {
      const currentPowers = this.owner.resolveIssuedStepPowers({ deviceId: device.id, desiredStepId: desired.stepId,
        previousStepId: desired.previousStepId,
        issuedAtMs: desired.targetPowerProbeStartedAtMs ?? desired.lastIssuedAtMs ?? desired.changedAtMs });
      if (currentPowers.planningPowerW !== desired.planningPowerW) {
        this.retireCommandSession(device, 'ladder_changed', desired, currentPowers.planningPowerW);
        return;
      }
    }
    if (isIssuedTargetPowerProbe(desired)
      && this.reconcileProbe(device, configuration, desired, evidence, nowMs)) return;
    if (!evidence) return;
    this.refuteChargerVerdict(device, evidence);
    const outcome = this.owner.observeMaximum(device.id, evidence.planningPowerW, nowMs);
    if (outcome.kind === 'refused_by_car') this.backOffRefusedRaise(device, outcome.level, evidence, nowMs);
    else this.logObservedMaximum(device, evidence, outcome);
  }

  /**
   * The car on the charger did not take the rung the charger reports: the level
   * stays and the probe back-off is armed, once per back-off.
   */
  private backOffRefusedRaise(
    device: ReachabilityDevice,
    level: TargetPowerReachabilityState,
    observation: TargetPowerExactObservation,
    nowMs: number,
  ): void {
    if ((level.nextProbeAtMs ?? 0) > nowMs) return;
    const reachability = armTargetPowerProbeBackOff(level, nowMs);
    const saved = this.owner.update(device.id, reachability);
    this.structuredLog.warn({
      event: 'target_power_probe_not_taken_by_car', deviceId: device.id, deviceName: device.name,
      observedPowerW: observation.planningPowerW, observedAtMs: observation.observedAtMs, ...reachability,
      ...(saved !== 'saved' ? { notSavedCause: saved } : {}),
    });
  }

  /**
   * The charger reports the step a settle judged it not to reach: the verdict
   * was wrong, so the evidence it replaced comes back, without its back-off.
   * Only a report answering that command counts: once the evidence changed, a
   * later step-up was judged, or the charger is in a new connection, the
   * verdict stands.
   */
  private refuteChargerVerdict(device: ReachabilityDevice, evidence: TargetPowerExactObservation): void {
    const verdict = this.chargerVerdicts.get(device.id);
    if (!verdict) return;
    // Read again: a plug-in seen this cycle may have released the back-off.
    const configuration = this.owner.readProbeConfiguration(device.id);
    if (configuration.kind !== 'proven' || !isSameEvidence(configuration.reachability, verdict.saved)) {
      this.chargerVerdicts.delete(device.id);
      return;
    }
    if (evidence.planningPowerW < verdict.requestedPowerW - 1) return;
    this.chargerVerdicts.delete(device.id);
    const saved = this.owner.restore(device.id, verdict.replaced);
    if (saved === 'other_connection') return;
    this.structuredLog.info({
      event: 'target_power_step_reached_after_settle', deviceId: device.id, deviceName: device.name,
      requestedPowerW: verdict.requestedPowerW, observedPowerW: evidence.planningPowerW,
      observedAtMs: evidence.observedAtMs, restoredMaxReachedPowerW: verdict.replaced?.maxReachedPowerW ?? null,
      ...(saved !== 'saved' ? { notSavedCause: saved } : {}),
    });
  }

  /**
   * The charger took the command. Whether the car took the rung is judged on
   * its report once the car has answered, so the probe ends here unjudged.
   */
  private leaveRungToCar(device: ReachabilityDevice, desired: IssuedTargetPowerDesired, nowMs: number): boolean {
    const carAnswer = this.owner.readCarOfferAnswer(device.id, nowMs);
    if (carAnswer.kind === 'taken' || carAnswer.kind === 'no_verdict') return false;
    this.store.confirmDesired(device.id, desired);
    if (carAnswer.kind === 'settling') this.scheduleSettlement(carAnswer.settlesAtMs);
    return true;
  }

  private reconcileProbe(
    device: ReachabilityDevice,
    configuration: Exclude<TargetPowerProbeConfiguration, { kind: 'unconfigured' }>,
    desired: IssuedTargetPowerDesired,
    evidence: TargetPowerExactObservation | undefined,
    nowMs: number,
  ): boolean {
    const transition = resolveTargetPowerReachabilityTransition(
      configuration.profileFingerprint,
      configuration.kind === 'proven' ? configuration.reachability : undefined,
      {
        requestedPowerW: desired.planningPowerW,
        confirmedMaxPowerW: desired.targetPowerProbeConfirmedMaxPowerW,
        issuedAtMs: desired.targetPowerProbeStartedAtMs,
        // A probe the charger acknowledged waits for its settled report as any
        // acknowledged command does; judging it at 90 s would fail a rung the
        // charger accepted and is still reporting.
        settleWindowMs: desired.status === 'acknowledged'
          ? ACKNOWLEDGED_COMMAND_SETTLE_MS : CONTROL_COMMAND_CONFIRMATION_MS,
      },
      evidence,
      nowMs,
    );
    if (transition.kind === 'waiting' || transition.kind === 'step_confirmed'
      || transition.kind === 'step_unanswered') return false;
    if (transition.kind === 'confirmed' && this.leaveRungToCar(device, desired, nowMs)) return false;
    const saved = this.owner.update(device.id, transition.reachability);
    if (saved !== 'saved' && saved !== 'unconfigured') {
      this.structuredLog.warn({ event: 'target_power_reachability_not_saved', cause: saved, source: 'probe',
        deviceId: device.id, deviceName: device.name, requestedPowerW: desired.planningPowerW,
        maxReachedPowerW: transition.reachability.maxReachedPowerW });
    }
    if (transition.kind === 'confirmed') {
      this.store.confirmDesired(device.id, desired);
      if (saved === 'saved') {
        this.structuredLog.info({ event: 'target_power_reachability_raised', deviceId: device.id,
          deviceName: device.name, requestedPowerW: desired.planningPowerW,
          source: 'probe', maxReachedPowerW: transition.reachability.maxReachedPowerW });
      }
    } else {
      this.store.deleteDesired(device.id);
      this.holdChargerVerdict(device.id, configuration, desired.planningPowerW, saved);
      const probeDetails = {
        deviceId: device.id,
        deviceName: device.name,
        requestedStepId: desired.stepId,
        requestedPowerW: desired.planningPowerW,
        issuedAtMs: desired.targetPowerProbeStartedAtMs,
        ...transition.reachability,
      };
      if (transition.kind === 'reported_below_request') {
        this.structuredLog.warn({
          event: 'target_power_step_settled_below_request',
          ...probeDetails,
          observedPowerW: transition.observation.planningPowerW,
          observedAtMs: transition.observation.observedAtMs,
        });
      } else {
        this.structuredLog.warn({ event: 'target_power_probe_no_post_command_report', ...probeDetails });
      }
    }
    return true;
  }

  private holdChargerVerdict(
    deviceId: string,
    before: Exclude<TargetPowerProbeConfiguration, { kind: 'unconfigured' }>,
    requestedPowerW: number,
    saved: ReturnType<TargetPowerReachabilityOwner['update']>,
  ): void {
    const after = this.owner.readProbeConfiguration(deviceId);
    if (saved !== 'saved' || after.kind !== 'proven') {
      this.chargerVerdicts.delete(deviceId);
      return;
    }
    this.chargerVerdicts.set(deviceId, {
      requestedPowerW,
      ...(before.kind === 'proven' ? { replaced: before.reachability } : {}),
      saved: after.reachability,
    });
  }
}
