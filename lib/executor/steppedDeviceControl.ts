import type { CurrentActionReceipt } from '../ports/steppedLoadWrite';
import type { MeasuredPowerObservedProbe, SteppedLoadProfile } from '../../packages/contracts/src/types';
import {
  getSteppedLoadLowestActiveStep, getSteppedLoadStep,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import { getDebugEmitter, type Logger as PinoLogger } from '../logging/logger';
import type { FlowSteppedLoadAdmission } from '../ports/flowSteppedLoadAdmission';
import type { MarkSteppedLoadDesiredStepIssuedParams } from '../ports/steppedCommand';
import { readExecutorDevice, type ExecutorDeviceReadDeps } from './executorDeviceRead';
import type { SteppedCommandStore } from './steppedCommandStore';
import type { SteppedReportedStepStore } from '../observer/steppedReportedStep';
import type { ReportSteppedLoadActualStepResult } from './steppedCommandState';
import {
  emitSteppedFeedbackLog, resolvePlannedDesiredStepId, resolvePlannedDesiredStepToPreserve,
} from './steppedFeedback';
import type { TargetPowerCommandLifecycle } from './targetPowerCommandLifecycle';

const emitDeviceDebug = getDebugEmitter('devices', 'devices');

/** Owner reads plus explicit reconciliation of app-action receipts. */
type SteppedDeviceControlSource = ExecutorDeviceReadDeps & {
  readCurrentAction: CurrentActionCheck;
  reconcileCurrentAction: CurrentActionCheck;
};
type CurrentActionCheck = (
  deviceId: string, receipt: CurrentActionReceipt, power: MeasuredPowerObservedProbe | undefined,
) => boolean;

/** Stepped-command lifecycle over owner-resolved configuration and admitted observations. */
export class SteppedDeviceControl {
  constructor(
    private readonly store: SteppedCommandStore,
    private readonly reportedStore: SteppedReportedStepStore,
    private readonly source: SteppedDeviceControlSource,
    private readonly targetPower: TargetPowerCommandLifecycle,
    private readonly admitFlowReport: (
      deviceId: string, stepId: string, powerW: number | undefined,
    ) => FlowSteppedLoadAdmission,
    private readonly readPlannedStep: (deviceId: string, profile: SteppedLoadProfile) => string | undefined,
    private readonly structuredLog: PinoLogger,
  ) {}

  getSteppedLoadProfile(deviceId: string): SteppedLoadProfile | null {
    const configuration = this.source.getDeviceConfiguration(deviceId);
    return configuration && 'steppedLoadProfile' in configuration ? configuration.steppedLoadProfile : null;
  }

  getSteppedLoadCommandSession(deviceId: string) {
    const configuration = this.source.getDeviceConfiguration(deviceId);
    const profile = configuration && 'steppedLoadProfile' in configuration
      ? configuration.steppedLoadProfile : undefined;
    const command = this.store.getDesired(deviceId);
    const acceptedCurrentAction = command && this.isCurrentActionValid(
      deviceId, profile, command, this.source.readCurrentAction,
    );
    return {
      command,
      ...(acceptedCurrentAction ? { acceptedCurrentAction: true as const } : {}),
      initializationAssumedStepId: this.store.peekInitializationLatch(deviceId,
        profile ? getSteppedLoadLowestActiveStep(profile)?.id : undefined),
      hasPriorStepCommand: this.store.hasPriorStepCommand(deviceId),
      reportedStepId: this.source.getObservedState(deviceId)?.reportedStepId,
      stepCommandPending: this.store.isStepCommandPending(deviceId),
      unansweredStepCommands: this.store.getUnansweredStepCommands(deviceId),
      rejectedStepCommands: this.store.getRejectedStepCommands(deviceId),
      flowStepRetryAtMs: configuration?.manualFlowSteppedLoad ? this.store.getFlowStepRetryAtMs(deviceId) : undefined,
      rejectedFlowStepRetry: this.store.getRejectedFlowStepRetry(deviceId),
    };
  }

  private isCurrentActionValid(
    deviceId: string, profile: SteppedLoadProfile | undefined,
    command: NonNullable<ReturnType<SteppedCommandStore['getDesired']>>,
    check: CurrentActionCheck,
  ): boolean {
    const receipt = command.currentActionReceipt;
    return receipt !== undefined && command.status === 'success'
      && profile !== undefined && getSteppedLoadStep(profile, command.stepId)?.planningPowerW === receipt.planningPowerW
      && check(deviceId, receipt, this.source.getObservedState(deviceId));
  }

  markSteppedLoadDesiredStepIssued(command: MarkSteppedLoadDesiredStepIssuedParams): void {
    this.targetPower.markDesiredStepIssued(command);
  }

  trackFlowStepAttempt(deviceId: string, stepId: string, issuedAtMs: number, discretionary: boolean) {
    const paceRetry = discretionary && this.source.getDeviceConfiguration(deviceId)?.manualFlowSteppedLoad === true;
    const recordAttempt = this.store.trackFlowStepAttempt(deviceId, stepId, issuedAtMs, paceRetry);
    return (outcome: Parameters<typeof recordAttempt>[0]): void => {
      const configuration = this.source.getDeviceConfiguration(deviceId);
      if (configuration && 'steppedLoadProfile' in configuration && !configuration.builtInSteppedLoadControl) {
        recordAttempt(outcome);
      }
    };
  }

  hasPendingTargetPowerProbe(): boolean { return this.store.hasPendingTargetPowerProbe(); }

  reconcileTargetPowerReachability(
    devices: Parameters<TargetPowerCommandLifecycle['reconcile']>[0], nowMs = Date.now(),
  ): void {
    for (const device of devices) {
      const configuration = this.source.getDeviceConfiguration(device.id);
      if (!configuration) continue;
      this.store.reconcileConfiguration(configuration);
      const command = this.store.getDesired(device.id);
      if (command?.currentActionReceipt && !this.isCurrentActionValid(
        device.id, 'steppedLoadProfile' in configuration ? configuration.steppedLoadProfile : undefined, command,
        this.source.reconcileCurrentAction,
      )) this.store.clearCommandSession(device.id);
    }
    this.store.reconcileFlowStepFeedback((deviceId) => this.source.getDeviceConfiguration(deviceId));
    this.targetPower.reconcile(devices, nowMs);
  }

  reportSteppedLoadActualStep(
    deviceId: string, stepId: string, planningPowerW?: number,
  ): ReportSteppedLoadActualStepResult {
    const previousReportedStepId = this.reportedStore.get(deviceId)?.stepId;
    const previousDesired = this.store.getDesired(deviceId);
    const admission = this.admitFlowReport(deviceId, stepId, planningPowerW);
    if (admission.kind !== 'accepted') {
      return this.ignoreReport(deviceId, stepId, admission);
    }
    const { profile, observation } = admission;
    const latestPlanDesiredStepId = this.readPlannedStep(deviceId, profile);
    const device = readExecutorDevice(this.source, deviceId);
    if (device) this.targetPower.reconcile([device], observation.observedAtMs);
    const changed = this.store.reportActualStep(observation);
    const preserved = resolvePlannedDesiredStepToPreserve(
      previousDesired, profile, latestPlanDesiredStepId, observation,
    );
    if (preserved) this.store.preserveDesiredStep(observation, preserved);
    if (changed === 'unchanged') {
      emitDeviceDebug({ event: 'stepped_load_feedback_unchanged', deviceId, stepId });
    } else {
      const deviceName = device ? device.name.trim() : `device ${deviceId}`;
      emitSteppedFeedbackLog(this.structuredLog, observation, deviceName,
        previousReportedStepId, previousDesired,
        resolvePlannedDesiredStepId(previousDesired, profile, latestPlanDesiredStepId));
    }
    return changed;
  }

  private ignoreReport(
    deviceId: string, stepId: string, admission: Exclude<FlowSteppedLoadAdmission, { kind: 'accepted' }>,
  ): ReportSteppedLoadActualStepResult {
    if (admission.kind === 'native_control') this.reportedStore.clear(deviceId);
    emitDeviceDebug({ event: 'stepped_load_feedback_ignored', deviceId, stepId,
      reason: admission.kind === 'native_control' ? 'native_wiring_enabled' : admission.kind });
    return admission.kind === 'invalid' ? 'invalid' : 'unchanged';
  }
}
