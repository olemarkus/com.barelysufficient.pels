import { readRuntimeUserObjectives, type SmartTaskAppContext } from './runtimeUserObjectives';
import type { MainTaskEvaluationSource } from './taskEvaluationSource';
import { createDeadlineLifecycle } from '../../lib/objectives/deferredObjectives/deadlineLifecycleRuntime';
import { readObjectiveForDeviceState } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { expireUserObjective } from '../../lib/objectives/deferredObjectives/objectiveWrite';
import type { AppContext } from '../../lib/app/appContext';
import {
  resolveSmartTaskDeviceExclusion,
  resolveSmartTaskHomeScope,
} from './smartTaskHomeScope';
import {
  DeferredObjectiveLifecycleEmitter, type DeferredObjectiveLifecycleEmitterDeps,
} from '../../lib/objectives/deferredObjectives/lifecycleEmitter';
import {
  requireDeferredObjectiveActivePlanRecorder,
  requireDeferredObjectivePlanHistoryRecorder,
  requireDeferredObjectiveEnergyDelivery,
} from './deferredRecorders';
import { resolveLifecycleFallbackRequest } from '../lifecycleFallbackRequest';
import { bindTemporaryTemperatureRead } from './temperatureSetpointsSeam';
import { projectLifecycleFallbackCommandState } from '../../lib/planInput/lifecycleFallbackDeviceProjection';
import { taskHasStandingControl } from '../../lib/objectives/deferredObjectives/taskOperatingMode';
import {
  getMainDecisionMode, requireDeviceManager, requirePlanService, requirePriceCoordinator,
} from './contextGuards';

const convergeLifecycleFallback = (
  ctx: AppContext,
  deviceId: string,
): 'settled' | 'pending' | 'unavailable' | 'undriveable' => {
  const commandState = projectLifecycleFallbackCommandState(
    ctx.deviceControlHelpers.getLifecycleFallbackDevice(deviceId), ctx.observer.getObservedState(deviceId),
  );
  if (commandState.state === 'unavailable') return 'unavailable';
  // Resolved BEFORE the executor port is required: answering "there is nothing
  // on this device to command" needs no dispatcher, and must not depend on one.
  const resolution = resolveLifecycleFallbackRequest(
    commandState.device,
    commandState.observedState,
    ctx.getShedBehavior(deviceId),
  );
  if (resolution.state === 'no_writable_axis') {
    // The one thing the old `'unsupported'` arm never did: say so. A device with
    // no commandable axis (a temperature-control-disabled thermostat with no
    // `onoff`) is a real configuration, so it takes the same graced retry as a
    // device PELS cannot observe — never an immediate, silent disarm.
    ctx.getStructuredLogger('deferred_objectives').warn({
      event: 'smart_task_fallback_device_undriveable',
      reasonCode: 'no_writable_axis',
      deviceId,
    });
    return 'undriveable';
  }
  const lifecycleFallback = ctx.lifecycleFallback;
  if (!lifecycleFallback) throw new Error('Lifecycle fallback must be initialized before deferred objectives.');
  return lifecycleFallback.converge(resolution.request).settled ? 'settled' : 'pending';
};

export const bindDeadlineLifecycle = (
  ctx: SmartTaskAppContext, source?: Pick<MainTaskEvaluationSource, 'readPreparationContinuation'>,
) => createDeadlineLifecycle({
  readGoal: (deviceId) => readObjectiveForDeviceState(readRuntimeUserObjectives(ctx), deviceId),
  readScope: (deviceId) => resolveSmartTaskHomeScope(ctx, deviceId),
  // An empty managed map carries no decision during startup. The
  // fallback's fresh observer and writable-axis gate still applies.
  isManaged: (deviceId) => resolveSmartTaskDeviceExclusion(ctx, deviceId) !== 'unmanaged',
  hasManualControl: (deviceId) => bindTemporaryTemperatureRead(ctx)(deviceId) !== null
    || ctx.observedTemperatureModeUpdates.hasManualTemperatureHold(deviceId),
  hasStandingControl: (deviceId) => taskHasStandingControl(
    getMainDecisionMode(ctx), deviceId,
    id => requirePriceCoordinator(ctx).getPriceOptimizationSettings()[id]?.enabled === true,
    id => ctx.isCapacityControlEnabled(id),
  ),
  readPreparationContinuation: source?.readPreparationContinuation,
  convergeFallback: (deviceId) => convergeLifecycleFallback(ctx, deviceId),
  abandonFallback: (deviceId) => ctx.lifecycleFallback?.abandon(deviceId),
  expireGoal: (deviceId, expected, nowMs) => {
    expireUserObjective({
      store: readRuntimeUserObjectives(ctx),
      activePlanRecorder: requireDeferredObjectiveActivePlanRecorder(ctx),
      planHistoryRecorder: requireDeferredObjectivePlanHistoryRecorder(ctx),
      hoursRemaining: ctx.deferredObjectiveHoursRemainingTracker,
      nowMs,
    }, deviceId, expected);
  },
});

/** Wire the lifecycle clock to the existing task, history and executor owners. */
export function createDeferredObjectiveLifecycleEmitter(
  ctx: SmartTaskAppContext,
  taskEvaluationSource: MainTaskEvaluationSource,
  reconcileModePreparation?: DeferredObjectiveLifecycleEmitterDeps['reconcileModePreparation'],
): DeferredObjectiveLifecycleEmitter {
  const history = requireDeferredObjectivePlanHistoryRecorder(ctx);
  return new DeferredObjectiveLifecycleEmitter({
    source: taskEvaluationSource,
    reconcileModePreparation,
    getDeferredObjectiveSettings: taskEvaluationSource.readTrustedObjectiveSettings,
    getDevices: () => requirePlanService(ctx).getPlanDevices(),
    getDailyBudgetSnapshot: () => ctx.dailyBudgetService?.getSnapshot() ?? null,
    deferredObjectiveHoursRemainingBus: ctx.deferredObjectiveHoursRemainingBus,
    deferredObjectiveHoursRemainingTracker: ctx.deferredObjectiveHoursRemainingTracker,
    ...bindDeadlineLifecycle(ctx, taskEvaluationSource),
    observeDeferredObjectivePlanHistory: (...args) => history.observeTick(...args),
    // Active-plan commitment WRITE, on the clock. The recorder gates replan
    // revisions to once per hour at :58 (first revision immediate); the planner
    // READS the committed plan every power cycle for its decoration. Driving the
    // write off the reliable 30 s clock means it can never be starved by
    // power-reading timing (the prior power-cycle commit could, in theory).
    observeDeferredObjectiveActivePlans: (diagnostics, nowMs) => {
      const recorder = requireDeferredObjectiveActivePlanRecorder(ctx);
      recorder.observe(diagnostics, nowMs);
      recorder.flushIfDirty();
    },
    energyDelivery: requireDeferredObjectiveEnergyDelivery(ctx),
    getDeviceConstraint: (deviceId) => requireDeviceManager(ctx).getTaskDeliveryConstraint(deviceId),
    getDeliveryControl: (deviceId) => requirePlanService(ctx).getTaskDeliveryControl(deviceId),
    isLiveMeasuredDraw: (deviceId) => ctx.observer.isLiveMeasuredDraw(deviceId),
  });
}
