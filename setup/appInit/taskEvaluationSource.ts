import { readRuntimeUserObjectives } from './runtimeUserObjectives';
import type { AppContext } from '../../lib/app/appContext';
import type { ModePriorityOrder } from '../../packages/shared-domain/src/settings/modePriorities';
import {
  CurrentPeriodNeedChecks, TaskAllocationRoster, type TaskEvaluationSource,
} from '../../lib/objectives/deferredObjectives';
import {
  createTrustedDeferredObjectiveSettingsReader, type TrustedObjectiveSettingsReader,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import {
  getMainDecisionMode, requireDailyBudgetService, requirePlanService, requirePriceCoordinator,
} from './contextGuards';
import {
  requireDeferredObjectiveActivePlanRecorder,
  requireDeferredObjectiveEnergyDelivery,
  requireDeferredObjectivePlanHistoryRecorder,
} from './deferredRecorders';
import { resolveSmartTaskDeviceExclusion } from './smartTaskHomeScope';
import { readScheduledPowerLimits } from './scheduledPowerLimits';
import type { AppRuntimeHandles } from '../appRuntimeHandles';

/**
 * The one binding of what the main home's smart-task evaluations read. The
 * service wiring builds it once and hands the instance to the plan engine's
 * decoration lane, the lifecycle clock and the create-task preview, so the
 * three differ only in the per-cycle inputs they hand the snapshot (clock,
 * devices, objective roster, daily budget). Every member is a live closure,
 * re-read on each call, so building the source before the price and plan
 * services exist is safe.
 */
export type MainTaskEvaluationSource = TaskEvaluationSource & {
  readTrustedObjectiveSettings: TrustedObjectiveSettingsReader;
  readPreparationContinuation(deviceId: string, nowMs: number): 'continues' | 'none' | 'unavailable';
};

export const buildTaskEvaluationSource = (
  ctx: AppContext,
  getPrioritiesForDevices: (deviceIds: readonly string[]) => ModePriorityOrder,
  handles?: Pick<AppRuntimeHandles, 'modePreparationLifecycle' | 'modePreparationGoals' | 'userObjectives'>,
): MainTaskEvaluationSource => ({
  readTrustedObjectiveSettings: createTrustedDeferredObjectiveSettingsReader(
    () => readRuntimeUserObjectives(ctx), () => ctx.getNow().getTime(),
  ),
  isCurrentPreparation: (origin) => handles?.modePreparationGoals?.isCurrent(origin, ctx.getNow().getTime())
    ?? handles?.modePreparationLifecycle?.isCurrent(origin) ?? false,
  readPreparationGoals: (nowMs) => handles?.userObjectives?.kind === 'legacy' ? 'legacy'
    : handles?.modePreparationGoals?.readSmartGoalsByDevice(nowMs),
  readPreparationContinuation: (deviceId, nowMs) => (
    handles?.modePreparationGoals?.readContinuation(deviceId, nowMs) ?? 'none'
  ),
  getOperatingMode: () => getMainDecisionMode(ctx),
  getChargingPhaseEnvelopes: (_nowMs) => requirePlanService(ctx).readChargingPhaseEnvelopes(),
  getChargingPhaseControl: (deviceId) => requirePlanService(ctx).readChargingPhaseControl(deviceId),
  allocationRoster: new TaskAllocationRoster(() => ctx.getNow()),
  currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
  getTimeZone: () => ctx.getTimeZone(),
  evSmartTaskSettings: (deviceId) => ctx.deviceControlSettings.getEvSmartTaskSettings(deviceId),
  prefersContinuousCharging: (deviceId) => ctx.deviceControlSettings.getChargingContinuityPreference(deviceId),
  getPlanPriceCostDisplay: () => requirePriceCoordinator(ctx).getPlanPriceCostDisplay(),
  getThermalDirection: (deviceId) => ctx.observer.getThermalDirection(deviceId),
  getPowerTracker: () => ctx.powerTracker,
  getPriceOptimizationEnabled: () => requirePriceCoordinator(ctx).getPriceOptimizationEnabled(),
  getDeferredObjectiveActivePlans: () => requireDeferredObjectiveActivePlanRecorder(ctx).getPlanningSnapshot(),
  getCapacitySettings: (nowMs) => readScheduledPowerLimits(ctx, nowMs),
  getGrossBackgroundKwh: (hour) => requireDailyBudgetService(ctx).getGrossBackgroundKwh(hour),
  hasSolarProduction: () => ctx.deviceReads.hasProductionCandidate(),
  // Native price periods, resolved in the price owner for every evaluation lane.
  getNativeTaskPriceRevision: (basis) => requirePriceCoordinator(ctx).getNativeTaskPriceRevision(basis),
  buildPriceHorizon: (nowMs, deadlineAtMs, basis) => (
    requirePriceCoordinator(ctx).buildPriceHorizon(nowMs, deadlineAtMs, basis)
  ),
  getPrioritiesForDevices,
  // A device out of the main planning lane resolves to its own dedicated
  // unknown diagnostic (never planned) instead of masquerading as a missing
  // device: `objective_device_in_sub_home` for multi-home v1 scope,
  // `objective_device_unmanaged` when the owner turned "Managed by PELS" off.
  // Membership absent (boot window / bare test contexts) with no sub-homes and
  // no explicit opt-out → `null` for every device, preserving exact
  // single-home behavior.
  resolveDeviceExclusion: (deviceId) => resolveSmartTaskDeviceExclusion(ctx, deviceId),
  hasObservedTask: (deviceId, objective) => (
    requireDeferredObjectivePlanHistoryRecorder(ctx).hasObservedTask(deviceId, objective)
  ),
  getStallClassification: (deviceId) => requirePlanService(ctx).getStallEvidence(deviceId),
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
});
