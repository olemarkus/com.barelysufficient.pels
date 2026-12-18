import type { DeferredObjectiveSlotWriteDeps, PreparationObjectiveWrites }
  from '../../lib/objectives/deferredObjectives/objectiveWrite';
import type { SmartTaskAppContext } from './runtimeUserObjectives';
import type { PlanInputSnapshotDevice } from '../../lib/planInput/runtimeDeviceRead';
import { bindSmartTaskWriteCheck } from '../../lib/objectives/deferredObjectives/smartTaskWriteDevice';
import { isRuntimePlannedDevice } from '../appDeviceSupport';
import {
  projectUserObjectiveRoster, readDeferredObjectiveRoster, type UserObjectiveReader,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import { createPlanHistoryWatermarkStore } from '../../lib/objectives/deferredObjectives/planHistoryWatermarkStore';
import { createPlanHistoryPersistence } from '../../lib/objectives/deferredObjectives/planHistoryPersistence';
import { createCurrentTaskEvaluationReader } from '../../lib/objectives/deferredObjectives/currentTaskEvaluation';
import {
  DeferredObjectiveActivePlanRecorder,
  DeferredObjectivePlanHistoryRecorder,
  type DeferredObjectiveDeviceWriteDeps,
} from '../../lib/objectives/deferredObjectives';
import { resolveSmartTaskHomeScope } from './smartTaskHomeScope';
import type { AppContext } from '../../lib/app/appContext';
import { createPlanHistoryStoreForApp } from './planHistoryStore';
import { coversTaskDeliveryInterval } from '../../lib/objectives/deferredObjectives/taskOperatingMode';
import {
  getMainDecisionMode, requirePlanService, requirePriceCoordinator,
} from './contextGuards';
import { EnergyTaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/energyDelivery';
import { createEnergyDeliveryStore } from '../../lib/objectives/deferredObjectives/energyDeliveryStore';
import { createTaskDeliveryStore } from '../../lib/objectives/deferredObjectives/taskDeliveryStore';
import {
  createActivePlanPersistence,
  createActivePlanStore,
  importLegacyActivePlans,
} from '../../lib/objectives/deferredObjectives/activePlanStore';
import { assembleActivePlansUiView, userPlanReports } from '../../lib/objectives/deferredObjectives/activePlansUiView';
import { emitDeferredObjectiveActivePlansUpdatedForApp } from '../settingsUiAppRuntime';

export function createDeferredObjectivePlanHistoryRecorder(
  ctx: SmartTaskAppContext,
): DeferredObjectivePlanHistoryRecorder {
  const store = createPlanHistoryStoreForApp(ctx);
  const delivery = requireDeferredObjectiveEnergyDelivery(ctx);
  return new DeferredObjectivePlanHistoryRecorder({
    ...createPlanHistoryPersistence(store, ctx.getStructuredLogger('deferred_objectives')),
    endedBus: ctx.deferredObjectiveEndedBus,
    getMeteredPricePeriods: (startMs, endMs) => requirePriceCoordinator(ctx).getMeteredPricePeriods(startMs, endMs),
    deliveryEvidence: delivery.deliveryEvidence.getDeliveryEvidence,
    heldDelivery: (deviceId, nowMs, ending) => ending?.kind === 'energy'
      ? delivery.closeEnergySpan(deviceId, ending, nowMs)
      : delivery.deviceDelivery.heldInterval(deviceId, nowMs),
    getLiveDrawAt: (deviceId, atMs) => ctx.observer.getLiveDrawAt(deviceId, atMs),
    offlineRecovery: {
      watermarkStore: createPlanHistoryWatermarkStore(
        ctx.homey.settings, ctx.getStructuredLogger('deferred_objectives'),
      ),
      readFreshRoster: () => readDeferredObjectiveRoster(ctx.readUserObjectiveStore()),
      bootAtMs: ctx.getNow().getTime(),
    },
  });
}

/**
 * The energy-task delivery counter on the app's userdata database. Its rows are
 * live task state, not history, but they change on every tick an energy task
 * draws, which is exactly the write rate `homey.settings` must never see.
 */
export function createDeferredObjectiveEnergyDelivery(ctx: AppContext): EnergyTaskDeliveryTracker {
  return new EnergyTaskDeliveryTracker(
    createEnergyDeliveryStore(ctx.getUserdataDatabase()),
    (deviceId, sinceMs) => coversTaskDeliveryInterval(
      getMainDecisionMode(ctx), ctx.observer, deviceId, sinceMs,
    ),
    () => getMainDecisionMode(ctx)?.mode === 'metered',
    createTaskDeliveryStore(ctx.getUserdataDatabase()),
  );
}

/** Persist whatever the smart-task stores hold unwritten, before shutdown. */
export function flushDeferredObjectiveRecorders(ctx: AppContext): void {
  ctx.deferredObjectivePlanHistoryRecorder?.finish(ctx.getNow().getTime());
  ctx.deferredObjectiveActivePlanRecorder?.liveReports?.close();
  ctx.deferredObjectiveActivePlanRecorder?.flushIfDirty();
  ctx.deferredObjectiveEnergyDelivery?.flushIfDirty();
}

export function requireDeferredObjectiveEnergyDelivery(
  ctx: Pick<AppContext, 'deferredObjectiveEnergyDelivery'>,
): EnergyTaskDeliveryTracker {
  if (!ctx.deferredObjectiveEnergyDelivery) {
    throw new Error('EnergyTaskDeliveryTracker must be initialized before plan engine setup.');
  }
  return ctx.deferredObjectiveEnergyDelivery;
}

export function requireDeferredObjectivePlanHistoryRecorder(
  ctx: AppContext,
): DeferredObjectivePlanHistoryRecorder {
  if (!ctx.deferredObjectivePlanHistoryRecorder) {
    throw new Error('DeferredObjectivePlanHistoryRecorder must be initialized before plan engine setup.');
  }
  return ctx.deferredObjectivePlanHistoryRecorder;
}

type GoalReportContext = Pick<AppContext,
  'capacityDryRun' | 'deferredObjectiveEnergyDelivery' | 'deferredObjectivePlanHistoryRecorder'
  | 'deviceControlSettings' | 'getDeviceSurfaces' | 'deferredObjectiveActivePlanRecorder'
> & {
  readUserObjectiveStore(): UserObjectiveReader;
  observedTemperatureModeUpdates: Pick<AppContext['observedTemperatureModeUpdates'], 'hasTemperatureHold'>;
};

export function readUserPlanView(ctx: GoalReportContext, plans: Parameters<typeof userPlanReports>[0]) {
  const roster = readDeferredObjectiveRoster(ctx.readUserObjectiveStore());
  if (roster.status === 'unavailable') return null;
  const reports = userPlanReports(plans, roster,
    (deviceId) => ctx.deviceControlSettings.getChargingContinuityPreference(deviceId),
    (deviceId, entry) => ctx.deferredObjectiveActivePlanRecorder?.getUserGoalDiagnostic(deviceId, entry));
  const view = assembleActivePlansUiView(
    reports, ctx.deferredObjectivePlanHistoryRecorder, requireDeferredObjectiveEnergyDelivery(ctx).getDeliveredKWh,
    (deviceId) => ctx.observedTemperatureModeUpdates.hasTemperatureHold(deviceId),
    { simulation: ctx.capacityDryRun, devices: reports.length ? ctx.getDeviceSurfaces() : [] },
  );
  return { view, roster: projectUserObjectiveRoster(roster) };
}

export function createDeferredObjectiveActivePlanRecorder(
  ctx: SmartTaskAppContext,
): DeferredObjectiveActivePlanRecorder {
  const store = createActivePlanStore(ctx.getUserdataDatabase());
  importLegacyActivePlans(ctx.homey.settings, store);
  const recorder = new DeferredObjectiveActivePlanRecorder({
    ...createActivePlanPersistence(store),
    onRevisionWritten: (event) => ctx.deferredObjectivePlanRevisionBus.publish(event),
  }, {
    project: (plans) => readUserPlanView(ctx, plans),
    publish: (view) => emitDeferredObjectiveActivePlansUpdatedForApp(ctx.homey, view),
  });
  ctx.observedTemperatureModeUpdates.onTemperatureHoldChanged(
    () => recorder.liveReports?.request(),
  );
  return recorder;
}

export function requireDeferredObjectiveActivePlanRecorder(
  ctx: AppContext,
): DeferredObjectiveActivePlanRecorder {
  if (!ctx.deferredObjectiveActivePlanRecorder) {
    throw new Error('DeferredObjectiveActivePlanRecorder must be initialized before plan engine setup.');
  }
  return ctx.deferredObjectiveActivePlanRecorder;
}

/** Bind writes to the device-scoped repository selected at boot. */
export const buildDeferredObjectiveSlotWriteDeps = (
  ctx: SmartTaskAppContext,
  nowMs: number,
): DeferredObjectiveSlotWriteDeps => {
  const activePlanRecorder = requireDeferredObjectiveActivePlanRecorder(ctx);
  const planHistoryRecorder = requireDeferredObjectivePlanHistoryRecorder(ctx);
  const delivery = requireDeferredObjectiveEnergyDelivery(ctx);
  return {
    store: ctx.readUserObjectiveStore(),
    activePlanRecorder,
    planHistoryRecorder,
    hoursRemaining: ctx.deferredObjectiveHoursRemainingTracker,
    nowMs,
    readCurrentTaskEvaluation: createCurrentTaskEvaluationReader({
      getDevices: () => requirePlanService(ctx).getPlanDevices(),
      getThermalDirection: (deviceId) => ctx.observer.getThermalDirection(deviceId),
      getDeliveredEnergyKWh: (id, deadline, identity) => delivery.readEndingEnergy(id, deadline, identity, nowMs),
      getStallClassification: (deviceId) => requirePlanService(ctx).getStallEvidence(deviceId),
      hasObservedTask: delivery.deliveryEvidence.hasObservedTask,
    }),
    // Multi-home v1 scope gate: durable relocation is a hard
    // `device_in_sub_home` refusal, while a provisional/global ownership fence
    // is the retryable `ownership_unavailable` lane. Every write surface builds
    // its deps here, so no caller can accidentally collapse the two states.
    resolveDeviceHomeScope: (deviceId) => resolveSmartTaskHomeScope(ctx, deviceId),
    validateUserGoal: bindSmartTaskWriteCheck<PlanInputSnapshotDevice>({
      findPlanInputDevice: (deviceId) => ctx.getPlanInputSnapshot('smart_task_eligibility')
        .find((entry) => entry.id === deviceId),
      isRuntimePlanned: isRuntimePlannedDevice,
      isPickerDevice: (deviceId) => ctx.getUiPickerDevices().some((entry) => entry.id === deviceId),
    }, () => getMainDecisionMode(ctx)),
  };
};

export const buildDeferredObjectiveDeviceWriteDeps = (
  ctx: SmartTaskAppContext,
  nowMs: number,
  preparationWrites: PreparationObjectiveWrites,
): DeferredObjectiveDeviceWriteDeps => ({
  ...buildDeferredObjectiveSlotWriteDeps(ctx, nowMs),
  ...preparationWrites,
});
