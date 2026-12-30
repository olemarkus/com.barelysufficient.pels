import type { SmartTaskAppContext } from './runtimeUserObjectives';
import type { HomeModeRead } from '../../lib/ports/homeModeRead';
import {
  CurrentPeriodNeedChecks, TaskAllocationRoster, type TaskEvaluationSource,
} from '../../lib/objectives/deferredObjectives';
import {
  createTrustedDeferredObjectiveSettingsReader, type TrustedObjectiveSettingsReader,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import {
  getMainDecisionMode, requireDailyBudgetService, requireDeviceManager, requirePlanService, requirePriceCoordinator,
} from './contextGuards';
import {
  requireDeferredObjectiveActivePlanRecorder,
  requireDeferredObjectiveEnergyDelivery,
} from './deferredRecorders';
import { createModeDemandRead } from './temperatureSetpointsSeam';
import { resolveSmartTaskDeviceExclusion } from './smartTaskHomeScope';
import type { AppRuntimeHandles } from '../appRuntimeHandles';
import type { DeviceHourlyEnergySource } from '../../lib/ports/deviceHourlyEnergy';

/**
 * The one binding of what the main home's smart-task evaluations read. The
 * service wiring builds it once and hands the instance to the plan engine's
 * decoration lane, the lifecycle clock and the create-task preview, so the
 * three differ only in the per-cycle inputs they hand the snapshot (clock,
 * devices, objective roster, daily budget). The live readers can be bound
 * before the price and plan services exist. The roster and period cache are
 * held once for the home.
 */
export type MainTaskEvaluationSource = TaskEvaluationSource & {
  /** Shared with the battery plan's managed-load forecast. */
  deviceHourlyEnergy: DeviceHourlyEnergySource;
  readTrustedObjectiveSettings: TrustedObjectiveSettingsReader;
  readPreparationContinuation(deviceId: string, nowMs: number): 'continues' | 'none' | 'unavailable';
};

export const buildTaskEvaluationSource = (
  ctx: SmartTaskAppContext,
  modes: HomeModeRead,
  handles: Pick<AppRuntimeHandles, 'userGoals'>,
  deviceHourlyEnergy: DeviceHourlyEnergySource,
): MainTaskEvaluationSource => {
  const getThermalDirection = (deviceId: string) => ctx.observer.getThermalDirection(deviceId);
  const preparationGoals = () => handles.userGoals?.readPreparationGoals();
  return {
    readTrustedObjectiveSettings: createTrustedDeferredObjectiveSettingsReader(
      ctx.readUserObjectiveStore, () => ctx.getNow().getTime(),
    ),
    isCurrentPreparation: (origin) => preparationGoals()?.isCurrent(origin, ctx.getNow().getTime()) ?? false,
    readPreparationGoals: (nowMs) => preparationGoals()?.readSmartGoalsByDevice(nowMs),
    readPreparationContinuation: (deviceId, nowMs) => (
      preparationGoals()?.readContinuation(deviceId, nowMs) ?? 'none'
    ),
    getOperatingMode: () => getMainDecisionMode(ctx),
    getChargingPhaseEnvelopes: (_nowMs) => requirePlanService(ctx).readChargingPhaseEnvelopes(),
    getChargingPhaseControl: (deviceId) => requirePlanService(ctx).readChargingPhaseControl(deviceId),
    state: {
      allocationRoster: new TaskAllocationRoster(() => ctx.getNow()),
      currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
    },
    getTimeZone: () => ctx.getTimeZone(),
    evSmartTaskSettings: (deviceId) => ctx.deviceControlSettings.getEvSmartTaskSettings(deviceId),
    prefersContinuousCharging: (deviceId) => ctx.deviceControlSettings.getChargingContinuityPreference(deviceId),
    getPlanPriceCostDisplay: () => requirePriceCoordinator(ctx).getPlanPriceCostDisplay(),
    getThermalDirection,
    taskAddsModeDemand: createModeDemandRead({ modes, getThermalDirection }),
    getPowerTracker: () => ctx.mainTracker.getState(),
    getPriceOptimizationEnabled: () => requirePriceCoordinator(ctx).getPriceOptimizationEnabled(),
    getDeferredObjectiveActivePlans: () => requireDeferredObjectiveActivePlanRecorder(ctx).getPlanningSnapshot(),
    getCapacitySettings: (nowMs) => ctx.capacity.scheduledLimits(nowMs),
    getGrossBackgroundKwh: (hour) => requireDailyBudgetService(ctx).getGrossBackgroundKwh(hour),
    hasSolarProduction: () => ctx.deviceReads.hasProductionCandidate(),
    // Native price periods, resolved in the price owner for every evaluation lane.
    getNativeTaskPriceRevision: (basis) => requirePriceCoordinator(ctx).getNativeTaskPriceRevision(basis),
    buildPriceHorizon: (nowMs, deadlineAtMs, basis) => (
      requirePriceCoordinator(ctx).buildPriceHorizon(nowMs, deadlineAtMs, basis)
    ),
    getPrioritiesForDevices: modes.getPrioritiesForDevices,
    deviceHourlyEnergy,
    // A device out of the main planning lane resolves to its own dedicated
    // unknown diagnostic (never planned) instead of masquerading as a missing
    // device: `objective_device_in_sub_home` for multi-home v1 scope,
    // `objective_device_unmanaged` when the owner turned "Managed by PELS" off.
    // Membership absent (boot window / bare test contexts) with no sub-homes and
    // no explicit opt-out → `null` for every device, preserving exact
    // single-home behavior.
    resolveDeviceExclusion: (deviceId) => resolveSmartTaskDeviceExclusion(ctx, deviceId),
    hasObservedTask: (deviceId, objective) => (
      requireDeferredObjectiveEnergyDelivery(ctx).deliveryEvidence.hasObservedTask(deviceId, objective)
    ),
    hasClaimedPeriod: (deviceId, objective) => (
      requireDeferredObjectiveEnergyDelivery(ctx).deliveryEvidence.hasClaimedPeriod(deviceId, objective)
    ),
    getStallClassification: (deviceId) => requirePlanService(ctx).getStallEvidence(deviceId),
    getDeviceConstraint: (deviceId) => requireDeviceManager(ctx).getTaskDeliveryConstraint(deviceId),
    // The count the lifecycle clock books, read lazily: the tracker is built
    // with the plan runtime.
    getDeliveredEnergyKWh: (...args) => requireDeferredObjectiveEnergyDelivery(ctx).getDeliveredKWh(...args),
    isReservationSuppressed: (...args) => (
      requireDeferredObjectiveEnergyDelivery(ctx).deliveryEvidence.isReservationSuppressed(...args)
    ),
    getEnergyIdleState: (deviceId, deadlineAtMs, identity) => (
      requireDeferredObjectiveEnergyDelivery(ctx).deliveryEvidence
        .getDeliveryEvidence(deviceId, deadlineAtMs, undefined, identity).energyIdle
    ),
  };
};
