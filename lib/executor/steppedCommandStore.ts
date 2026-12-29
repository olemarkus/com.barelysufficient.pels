/**
 * Executor-owned stepped-command store.
 *
 * The commanded axis for a stepped load — what rung PELS asked for, whether the
 * ask is still in flight, and what the device last reported back — is executor
 * state. Device-owner configuration and Observer evidence drive the executor's
 * settle sweep; the plan-input producer only reads the command state.
 *
 * The store is the canonical owner in BOTH directions. Writes go through the
 * lifecycle methods; reads go through the accessors, which hand out the record
 * rather than the maps, so no consumer can mutate the backing state in place.
 * The bag itself (`DeviceControlRuntimeState`) and the transitions over it stay
 * in `steppedCommandState.ts` — this class owns the instance and is the only
 * path to it.
 *
 * **Two axes, deliberately kept apart.** `desired` is what PELS commanded;
 * `reported` is what the device attested through a Flow. A device's echo of
 * its accepted setting only acknowledges `desired`; it is not a report. They answer different
 * questions and neither is derived from the other — see the module docblock in
 * `steppedCommandState.ts`.
 *
 */

import type { FlowSteppedLoadObservation } from '../ports/flowSteppedLoadAdmission';
import { matchesNativeStepRejection, type NativeStepRejection, type UnansweredStepCommands } from './executablePlan';
import type { SteppedLoadProfile, SteppedLoadStep } from '../../packages/contracts/src/types';
import { STEP_COMMAND_UNANSWERED_AFTER } from './deviceExecutionState';
import type { DeviceConfigurationRead } from '../ports/deviceConfigurationRead';
import {
  getSteppedLoadLowestActiveStep, getSteppedLoadStep,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import {
  confirmSteppedLoadDesiredStep,
  createDeviceControlRuntimeState,
  expireConfirmedDesiredStepOnBinaryOff,
  markSteppedLoadDesiredStepIssued,
  noteSteppedLoadAcknowledgedStep,
  noteSteppedLoadReportedStep,
  preserveSteppedLoadDesiredStep,
  pruneStaleSteppedLoadCommandStates,
  reportSteppedLoadActualStep,
  resolveSteppedLoadCommandRetryDelayMs,
  type DeviceControlRuntimeState,
  type ReportSteppedLoadActualStepResult,
  type SteppedLoadDesiredRuntimeState,
} from './steppedCommandState';
import type { SteppedReportedStepStore } from '../observer/steppedReportedStep';
import type { SteppedDeviceLimitChange } from '../ports/deviceLimitEvents';
import type { HomeId } from '../utils/settingsKeys';
import type { SteppedCommandConfirmation } from '../observer/steppedSettleSnapshot';
import type { MarkSteppedLoadDesiredStepIssuedParams } from '../ports/steppedCommand';
import type { StepDownRetirement } from '../planContract/executionPlan';
import type { ControlContestRecording } from '../ports/controlContest';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../ports/controlCommandConfirmation';
import { isSteppedLoadCommandInFlight } from '../ports/steppedCommand';

type FlowStepFeedback = {
  stepId: string;
  issuedAtMs: number;
  warnAtMs: number;
  retry?: { issuedAtMs: number; attempts: number };
  rejected?: { stepId: string; retryAtMs: number; attempts: number };
};

export class SteppedCommandStore {
  private readonly state: DeviceControlRuntimeState = createDeviceControlRuntimeState();
  // The Flow can stop answering across many otherwise independent command sessions.
  private readonly flowFeedback = new Map<string, FlowStepFeedback>();
  private readonly nativeRejections = new Map<string, NativeStepRejection>();

  /**
   * The observer's record of what the device attested. Injected, not owned:
   * reconciling a command against a report is this layer's job, but the report
   * itself belongs to `lib/observer/steppedReportedStep.ts`. The contest record
   * hears each confirmation and each command session that ends here.
   */
  constructor(
    private readonly reportedStore: SteppedReportedStepStore,
    private readonly contests: ControlContestRecording,
  ) {}

  // --- Commanded axis: reads -------------------------------------------------

  getRejectedStepCommands(deviceId: string): NativeStepRejection | undefined {
    return this.nativeRejections.get(deviceId);
  }

  /**
   * The step the device's last level command was refused for, on this ladder: its
   * app answered a native write with an error, or its Flow could not be started.
   */
  getRefusedStepId(deviceId: string, profile: SteppedLoadProfile): string | undefined {
    const native = this.nativeRejections.get(deviceId);
    if (native) {
      const step = getSteppedLoadStep(profile, native.stepId);
      return step?.planningPowerW === native.planningPowerW ? native.stepId : undefined;
    }
    return getSteppedLoadStep(profile, this.flowFeedback.get(deviceId)?.rejected?.stepId)?.id;
  }

  recordNativeStepRejection(homeId: HomeId, deviceId: string, step: SteppedLoadStep, issuedAtMs: number): void {
    const prior = this.nativeRejections.get(deviceId);
    const count = prior && matchesNativeStepRejection(prior, homeId, step) ? prior.count + 1 : 1;
    this.nativeRejections.set(deviceId, {
      homeId, stepId: step.id, planningPowerW: step.planningPowerW, count, lastAttemptMs: issuedAtMs,
    });
  }

  retainNativeStepRejections(homeId: HomeId, planned: ReadonlyMap<string, { level: string | null }>): void {
    for (const [deviceId, rejection] of this.nativeRejections) {
      if (rejection.homeId === homeId && planned.get(deviceId)?.level !== rejection.stepId) {
        this.nativeRejections.delete(deviceId);
      }
    }
  }

  private confirmRejectedStep(deviceId: string, stepId: string, observedAtMs: number): void {
    const rejection = this.nativeRejections.get(deviceId);
    if (rejection?.stepId === stepId && observedAtMs >= rejection.lastAttemptMs) {
      this.nativeRejections.delete(deviceId);
    }
  }

  /** The tracked desired-step command, or `undefined` when nothing is tracked. */
  getDesired(deviceId: string): SteppedLoadDesiredRuntimeState | undefined {
    return this.state.steppedLoadDesiredByDeviceId.get(deviceId);
  }

  /**
   * The lowest-step initialization latch, reconciled against the ladder now in
   * force and returned only if it still names that ladder's lowest active rung.
   * A latch that does not is stale — the profile changed under it — so the whole
   * command session goes with it.
   *
   * The verdict lives here because it is one question with one answer. Both
   * callers used to read the raw latch and re-derive "is it still valid" from
   * the ladder themselves: the same comparison written twice, one edit away
   * from two answers.
   */
  peekInitializationLatch(
    deviceId: string,
    lowestActiveStepId: string | undefined,
  ): string | undefined {
    const latched = this.state.steppedLoadInitializedAtLowestStepByDeviceId.get(deviceId);
    return latched === lowestActiveStepId ? latched : undefined;
  }

  /**
   * The write half of the same question, for the settle sweep: a latch that no
   * longer names the ladder's lowest active rung is stale — the profile changed
   * under it — so the whole command session goes with it. Split from the read so
   * that ASKING what the latch is cannot change it; the read runs on every plan
   * input build, and a read that mutates is why this lifecycle had to move.
   */
  reconcileInitializationLatch(deviceId: string, lowestActiveStepId: string | undefined): void {
    const latched = this.state.steppedLoadInitializedAtLowestStepByDeviceId.get(deviceId);
    if (latched === undefined || latched === lowestActiveStepId) return;
    this.clearCommandSession(deviceId);
  }

  getFlowStepRetryAtMs(deviceId: string): number | undefined {
    const retry = this.flowFeedback.get(deviceId)?.retry;
    if (!retry) return undefined;
    const delay = resolveSteppedLoadCommandRetryDelayMs(retry.attempts - 1);
    return retry.issuedAtMs + CONTROL_COMMAND_CONFIRMATION_MS + delay;
  }

  getRejectedFlowStepRetry(deviceId: string): { stepId: string; retryAtMs: number } | undefined {
    return this.flowFeedback.get(deviceId)?.rejected;
  }

  trackFlowStepAttempt(deviceId: string, stepId: string, issuedAtMs: number, paceRetry: boolean):
    (outcome: 'requested' | 'rejected') => void {
    const previousReport = this.reportedStore.get(deviceId);
    return (outcome) => {
      // The feedback Flow can report before the trigger call returns, even in the same clock tick.
      const report = this.reportedStore.get(deviceId);
      if (report && report !== previousReport && report.updatedAtMs >= issuedAtMs) return;
      this.recordFlowStepAttempt(deviceId, stepId, issuedAtMs, paceRetry, outcome);
    };
  }

  private recordFlowStepAttempt(
    deviceId: string, stepId: string, issuedAtMs: number, paceRetry: boolean, outcome: 'requested' | 'rejected',
  ): void {
    const previous = this.flowFeedback.get(deviceId);
    const warnAtMs = outcome === 'rejected' ? issuedAtMs : issuedAtMs + CONTROL_COMMAND_CONFIRMATION_MS;
    const attempts = previous?.rejected?.stepId === stepId ? previous.rejected.attempts : 0;
    this.flowFeedback.set(deviceId, {
      stepId,
      issuedAtMs,
      warnAtMs: Math.min(warnAtMs, previous?.warnAtMs ?? warnAtMs),
      retry: paceRetry && outcome === 'requested'
        ? { issuedAtMs, attempts: (previous?.retry?.attempts ?? 0) + 1 }
        : previous?.retry,
      rejected: outcome === 'rejected'
        ? { stepId, retryAtMs: issuedAtMs + resolveSteppedLoadCommandRetryDelayMs(attempts), attempts: attempts + 1 }
        : undefined,
    });
  }

  reconcileFlowStepFeedback(readConfiguration: (deviceId: string) => DeviceConfigurationRead | undefined): void {
    for (const deviceId of this.flowFeedback.keys()) {
      const configuration = readConfiguration(deviceId);
      if (!configuration || !('steppedLoadProfile' in configuration) || configuration.builtInSteppedLoadControl) {
        this.flowFeedback.delete(deviceId);
      }
    }
  }

  /** Retire command state that refers to a control axis or rung removed by its owner. */
  reconcileConfiguration(configuration: DeviceConfigurationRead): void {
    if (!('steppedLoadProfile' in configuration)) {
      this.clearCommandSession(configuration.id);
      return;
    }
    const profile = configuration.steppedLoadProfile;
    // A planning probe can sit above this confirmed ladder. The next plan retires a removed
    // level through retainNativeStepRejections, even if the device has yet to confirm any step.
    if (!configuration.builtInSteppedLoadControl) this.nativeRejections.delete(configuration.id);
    const desired = this.getDesired(configuration.id);
    // An EV target-power command carries its planning watts and may name the rung
    // above the confirmed ladder. `TargetPowerCommandLifecycle` retires it against
    // the planner's ladder instead, so an unacknowledged probe keeps its pacing.
    if (desired && desired.planningPowerW === undefined
      && (!getSteppedLoadStep(profile, desired.stepId)
        || (desired.previousStepId !== undefined && !getSteppedLoadStep(profile, desired.previousStepId)))) {
      this.clearCommandSession(configuration.id);
    }
    this.reconcileInitializationLatch(configuration.id, getSteppedLoadLowestActiveStep(profile)?.id);
  }

  /** Whether a step command was actually issued during this on-session. */
  hasPriorStepCommand(deviceId: string): boolean {
    return this.state.steppedLoadStepCommandIssuedByDeviceId.has(deviceId);
  }

  /** Whether anything at all is tracked — the settle pass's cheap early out. */
  hasTrackedState(): boolean {
    return this.nativeRejections.size > 0 || this.flowFeedback.size > 0
      || this.state.steppedLoadDesiredByDeviceId.size > 0
      || this.state.steppedLoadInitializedAtLowestStepByDeviceId.size > 0
      || this.state.steppedLoadStepCommandIssuedByDeviceId.size > 0
      || this.state.steppedLoadLastBinaryOnByDeviceId.size > 0;
  }

  getUnansweredStepCommands(deviceId: string, nowMs = Date.now()): UnansweredStepCommands {
    const feedback = this.flowFeedback.get(deviceId);
    if (feedback) {
      return nowMs >= feedback.warnAtMs ? { kind: 'flow_unanswered', stepId: feedback.stepId } : { kind: 'none' };
    }
    const desired = this.state.steppedLoadDesiredByDeviceId.get(deviceId);
    return desired?.answer.kind === 'unanswered' && desired.answer.expiredCount > 0
      ? { kind: 'unanswered', stepId: desired.stepId, count: desired.answer.expiredCount }
      : { kind: 'none' };
  }

  /**
   * Whether the device's card says its level change was not confirmed, for the
   * settings UI's setup recommendation.
   */
  isLevelUnconfirmed(deviceId: string): boolean {
    const unanswered = this.getUnansweredStepCommands(deviceId);
    return unanswered.kind === 'flow_unanswered'
      || (unanswered.kind === 'unanswered' && unanswered.count >= STEP_COMMAND_UNANSWERED_AFTER);
  }

  /**
   * Whether any device is mid-probe: an in-flight command that admitted a rung
   * above the confirmed EV ceiling. The probe scheduler asks this to decide
   * whether a settlement pass is still owed.
   */
  hasPendingTargetPowerProbe(): boolean {
    for (const desired of this.state.steppedLoadDesiredByDeviceId.values()) {
      if (
        isSteppedLoadCommandInFlight(desired.status)
        && desired.targetPowerProbeConfirmedMaxPowerW !== undefined
        && desired.targetPowerProbeStartedAtMs !== undefined
      ) {
        return true;
      }
    }
    return false;
  }

  // --- Writes ----------------------------------------------------------------

  markDesiredStepIssued(command: Omit<MarkSteppedLoadDesiredStepIssuedParams, 'unacknowledged'>): void {
    markSteppedLoadDesiredStepIssued(this.state, command);
  }

  preserveDesiredStep(observation: FlowSteppedLoadObservation, desiredStepId: string): void {
    preserveSteppedLoadDesiredStep(this.state, observation, desiredStepId);
  }

  reportActualStep(observation: FlowSteppedLoadObservation): ReportSteppedLoadActualStepResult {
    const result = reportSteppedLoadActualStep(this.state, this.reportedStore, observation);
    const { deviceId, stepId, observedAtMs } = observation;
    const feedback = this.flowFeedback.get(deviceId);
    if (feedback && observedAtMs >= feedback.issuedAtMs) this.flowFeedback.delete(deviceId);
    this.confirmRejectedStep(deviceId, stepId, observedAtMs);
    this.contests.controlReported({ deviceId, setting: 'level', value: stepId, reportedAtMs: observedAtMs });
    return result;
  }

  /** Acknowledge or contradict the tracked command by the device's setting echo (`noteSteppedLoadAcknowledgedStep`). */
  noteAcknowledgedStep(deviceId: string, stepId: string, observedAtMs: number): void {
    noteSteppedLoadAcknowledgedStep(this.state, deviceId, stepId, observedAtMs);
    this.confirmRejectedStep(deviceId, stepId, observedAtMs);
  }

  /** Settle the tracked command against the step the device reports (`noteSteppedLoadReportedStep`). */
  noteReportedStep(deviceId: string, stepId: string, reportedAtMs: number): void {
    noteSteppedLoadReportedStep(this.state, deviceId, stepId, reportedAtMs);
    this.confirmRejectedStep(deviceId, stepId, reportedAtMs);
    const feedback = this.flowFeedback.get(deviceId);
    if (feedback && reportedAtMs > feedback.issuedAtMs) this.flowFeedback.delete(deviceId);
    this.contests.controlReported({ deviceId, setting: 'level', value: stepId, reportedAtMs });
  }

  /** Consume an issued limit or resume only for this home's matching physical report. */
  takeReportedDeviceLimitChange(
    deviceId: string,
    homeId: HomeId,
    report: Extract<SteppedCommandConfirmation, { state: 'observed' }>,
  ): SteppedDeviceLimitChange | undefined {
    const desired = this.getDesired(deviceId);
    if (!desired || desired.deviceLimitChange?.homeId !== homeId || desired.status !== 'success'
      || desired.stepId !== report.observedStepId || desired.lastIssuedAtMs === undefined
      || report.observedAtMs < desired.lastIssuedAtMs) return undefined;
    const { deviceLimitChange, ...remaining } = desired;
    this.state.steppedLoadDesiredByDeviceId.set(deviceId, remaining);
    return deviceLimitChange;
  }

  /**
   * Forget the whole command session for a device whose ladder changed under
   * it: the latched initialization step no longer names a rung on the current
   * profile, so the desired command and the issued-command latch describe a
   * ladder that is gone.
   */
  clearCommandSession(deviceId: string): void {
    this.nativeRejections.delete(deviceId);
    this.state.steppedLoadInitializedAtLowestStepByDeviceId.delete(deviceId);
    this.state.steppedLoadDesiredByDeviceId.delete(deviceId);
    this.state.steppedLoadStepCommandIssuedByDeviceId.delete(deviceId);
    this.contests.commandReleased(deviceId, 'level');
  }

  retireStepDown(deviceId: string, retirement: StepDownRetirement): void {
    const tracked = this.getDesired(deviceId);
    if (tracked?.stepId !== retirement.stepId || tracked.lastIssuedAtMs !== retirement.issuedAtMs) return;
    if (isSteppedLoadCommandInFlight(tracked.status) || tracked.status === 'stale') this.deleteDesired(deviceId);
  }

  // --- Lifecycle ------------------------------------------------------------

  confirmDesired(deviceId: string, desired: SteppedLoadDesiredRuntimeState): void {
    confirmSteppedLoadDesiredStep(this.state, deviceId, desired);
  }

  /** An on→off edge ends the command session, and with it the command PELS stood behind. */
  expireConfirmedDesiredOnBinaryOff(deviceId: string, observedOn: boolean): void {
    const tracked = this.state.steppedLoadDesiredByDeviceId.has(deviceId);
    expireConfirmedDesiredStepOnBinaryOff(this.state, deviceId, observedOn);
    if (tracked && !this.state.steppedLoadDesiredByDeviceId.has(deviceId)) {
      this.contests.commandReleased(deviceId, 'level');
    }
  }

  pruneStale(nowMs: number = Date.now()): boolean {
    return pruneStaleSteppedLoadCommandStates(this.state, nowMs);
  }

  /**
   * Forget the tracked command outright. The reachability probe does this when
   * a step settles BELOW what was asked for: the command is answered, and the
   * answer is "not at that rung", so nothing is in flight any more.
   */
  deleteDesired(deviceId: string): void {
    this.state.steppedLoadDesiredByDeviceId.delete(deviceId);
    this.contests.commandReleased(deviceId, 'level');
  }

}

export const createSteppedCommandStore = (
  reportedStore: SteppedReportedStepStore,
  contests: ControlContestRecording,
): SteppedCommandStore => new SteppedCommandStore(reportedStore, contests);
