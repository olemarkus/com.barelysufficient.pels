import type { DeviceControlHelpers } from '../lib/app/deviceControlHelpers';
import type { AppContext } from '../lib/app/appContext';
import { DeviceTargetPowerReachabilityOwner } from '../lib/device/deviceTargetPowerReachabilityOwner';
import { SteppedDeviceControl } from '../lib/executor/steppedDeviceControl';
import { TargetPowerCommandLifecycle } from '../lib/executor/targetPowerCommandLifecycle';
import { DeviceControlProjection } from '../lib/planInput/deviceControlProjection';
import { getLogger } from '../lib/logging/logger';
import { requireDeviceManager, requirePlanService } from './appInit/contextGuards';

/** Bind owner reads, executor lifecycle and pure runtime projection. */
export const createDeviceControlHelpers = (
  ctx: AppContext,
  onReachabilityApplied: (deviceId: string) => void,
  scheduleSettlement: (dueAtMs: number) => void,
): DeviceControlHelpers => {
  const structuredLog = getLogger('devices');
  const reachabilityOwner = new DeviceTargetPowerReachabilityOwner(
    (deviceId) => ctx.deviceControlSettings.getDeviceTargetPowerConfig(deviceId),
    (deviceId) => ctx.deviceConfiguration.get(deviceId),
    (deviceId, reachability) => ctx.deviceControlSettings.updateTargetPowerReachability(deviceId, reachability).applied,
    onReachabilityApplied,
    (deviceId, nowMs) => requireDeviceManager(ctx).evOfferResponse.answerOffer(deviceId, nowMs),
    (deviceId) => requireDeviceManager(ctx).readChargerConnection(deviceId),
  );
  const targetPower = new TargetPowerCommandLifecycle(ctx.steppedCommandStore, reachabilityOwner,
    scheduleSettlement, structuredLog);
  const control = new SteppedDeviceControl(ctx.steppedCommandStore, ctx.steppedReportedStore, {
    getDeviceConfiguration: (deviceId) => ctx.deviceConfiguration.get(deviceId),
    getDeviceConfigurations: () => ctx.deviceConfiguration.getAll(),
    getObservedState: (deviceId) => ctx.observer.getObservedRecord(deviceId),
    readCurrentAction: (deviceId, receipt, power) => (
      requireDeviceManager(ctx).chargingCurrentControl.sessions.readCurrentAction(deviceId, receipt, power)
    ),
    reconcileCurrentAction: (deviceId, receipt, power) => (
      requireDeviceManager(ctx).chargingCurrentControl.sessions.reconcileCurrentAction(deviceId, receipt, power)
    ),
  }, targetPower,
  (deviceId, stepId, powerW) => requireDeviceManager(ctx).reportSteppedLoadActualStep(deviceId, stepId, powerW),
  (deviceId, profile) => requirePlanService(ctx).getLatestPlannedStepId(deviceId, profile), structuredLog);
  const projection = new DeviceControlProjection(ctx.steppedCommandStore, ctx.deviceConfiguration,
    (deviceId) => ctx.observer.getObservedRecord(deviceId),
    (deviceId) => ctx.deviceControlSettings.isTemperatureControlDisabled(
      deviceId, ctx.deviceReads.descriptor(deviceId),
    ));
  return {
    getSteppedLoadProfile: control.getSteppedLoadProfile.bind(control),
    describeTargetPowerReachability: reachabilityOwner.describe.bind(reachabilityOwner),
    getSteppedLoadCommandSession: control.getSteppedLoadCommandSession.bind(control),
    markSteppedLoadDesiredStepIssued: control.markSteppedLoadDesiredStepIssued.bind(control),
    trackFlowStepAttempt: control.trackFlowStepAttempt.bind(control),
    hasPendingTargetPowerProbe: control.hasPendingTargetPowerProbe.bind(control),
    reconcileTargetPowerReachability: control.reconcileTargetPowerReachability.bind(control),
    reportSteppedLoadActualStep: control.reportSteppedLoadActualStep.bind(control),
    decorateTargetSnapshotList: projection.decorateTargetSnapshotList.bind(projection),
    getLifecycleFallbackDevice: projection.getLifecycleFallbackDevice.bind(projection),
    getRuntimeControlDevice: projection.getRuntimeControlDevice.bind(projection),
  };
};
