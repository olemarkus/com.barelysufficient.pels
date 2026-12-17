import { readRuntimeUserObjectives, type SmartTaskAppContext } from './runtimeUserObjectives';
import type { PlanInputSnapshotDevice } from '../../lib/planInput/runtimeDeviceRead';
import { bindSmartTaskWriteCheck } from '../../lib/objectives/deferredObjectives/smartTaskWriteDevice';
import { isRuntimePlannedDevice } from '../appDeviceSupport';
import {
  readDeferredObjectiveRoster, type ObjectiveGoalReadSource, type ObjectiveSettingsStore,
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
    deliveryEvidence: delivery.deliveryEvidence,
    heldDelivery: (deviceId, nowMs) => delivery.deviceDelivery.heldInterval(deviceId, nowMs),
    getLiveDrawAt: (deviceId, atMs) => ctx.observer.getLiveDrawAt(deviceId, atMs),
    offlineRecovery: {
      watermarkStore: createPlanHistoryWatermarkStore(
        ctx.homey.settings, ctx.getStructuredLogger('deferred_objectives'),
      ),
      readFreshRoster: () => readDeferredObjectiveRoster(readRuntimeUserObjectives(ctx)),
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
  );
}

/** Persist whatever the smart-task stores hold unwritten, before shutdown. */
export function flushDeferredObjectiveRecorders(ctx: AppContext): void {
  ctx.deferredObjectivePlanHistoryRecorder?.finish(ctx.getNow().getTime());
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
  'deferredObjectiveEnergyDelivery' | 'deferredObjectivePlanHistoryRecorder' | 'deviceControlSettings'
> & {
  homey: { settings: ObjectiveSettingsStore };
  readUserObjectiveStore?(): ObjectiveGoalReadSource;
};

export function readUserPlanView(ctx: GoalReportContext, plans: Parameters<typeof userPlanReports>[0]) {
  const roster = readDeferredObjectiveRoster(ctx.readUserObjectiveStore?.() ?? ctx.homey.settings);
  const reports = userPlanReports(plans, roster,
    (deviceId) => ctx.deviceControlSettings.getChargingContinuityPreference(deviceId));
  return assembleActivePlansUiView(
    reports, ctx.deferredObjectivePlanHistoryRecorder, requireDeferredObjectiveEnergyDelivery(ctx).getDeliveredKWh,
  );
}

export function createDeferredObjectiveActivePlanRecorder(
  ctx: SmartTaskAppContext,
): DeferredObjectiveActivePlanRecorder {
  const store = createActivePlanStore(ctx.getUserdataDatabase());
  importLegacyActivePlans(ctx.homey.settings, store);
  const recorder = new DeferredObjectiveActivePlanRecorder({
    ...createActivePlanPersistence(store, () => emitDeferredObjectiveActivePlansUpdatedForApp(
      ctx.homey,
      // The view the bootstrap serves (`AppSmartTaskPayloads`), so the
      // WebView applies a push exactly as it applies the bootstrap.
      readUserPlanView(ctx, recorder.getPlanningSnapshot()),
      (message, error) => ctx.error(message, error),
    )),
    onRevisionWritten: (event) => ctx.deferredObjectivePlanRevisionBus.publish(event),
  });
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

/**
 * Build the shared device-scoped write deps for the per-device-key objective
 * write ops. Both the create-smart-task widget path (app.ts) and the deadline
 * Flow cards (via appInit) route their settings writes through ops built on
 * this. Each op touches only the target device's own settings key, so there is
 * no shared-map read-modify-write to clobber a sibling — the store is
 * `homey.settings` directly (it structurally satisfies `ObjectiveSettingsStore`).
 */
export const buildDeferredObjectiveDeviceWriteDeps = (
  ctx: SmartTaskAppContext,
  nowMs: number,
  preparationWrites?: import('../../lib/objectives/deferredObjectives/objectiveWrite').PreparationObjectiveWrites,
): DeferredObjectiveDeviceWriteDeps => {
  const activePlanRecorder = requireDeferredObjectiveActivePlanRecorder(ctx);
  const planHistoryRecorder = requireDeferredObjectivePlanHistoryRecorder(ctx);
  return {
    store: readRuntimeUserObjectives(ctx),
    activePlanRecorder,
    planHistoryRecorder,
    hoursRemaining: ctx.deferredObjectiveHoursRemainingTracker,
    nowMs,
    ...preparationWrites,
    readCurrentTaskEvaluation: createCurrentTaskEvaluationReader({
      getDevices: () => requirePlanService(ctx).getPlanDevices(),
      getThermalDirection: (deviceId) => ctx.observer.getThermalDirection(deviceId),
      getDeliveredEnergyKWh: requireDeferredObjectiveEnergyDelivery(ctx).getDeliveredKWh,
      getStallClassification: (deviceId) => requirePlanService(ctx).getStallEvidence(deviceId),
      hasObservedTask: (deviceId, objective) => planHistoryRecorder.hasObservedTask(deviceId, objective),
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
