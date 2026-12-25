import { DeviceWriteSuperseded, withDeviceWriteFence } from '../../lib/utils/deviceWriteFence';
import { createDeviceLimitFlowEmitter } from '../../flowCards/deviceLimitCards';
import { getCurrentHourContext } from '../../lib/plan/planHourContext';
import { ChargingPhasePauseRecorder, type ChargingPhasePauseTarget } from '../../lib/executor/chargingPhasePause';
import { ExecutionState } from '../../lib/executor/executionState';
import type { ControlContestRecording } from '../../lib/ports/controlContest';
import { PlanExecutionFeedback } from '../../lib/plan/planExecutionFeedback';
import { createChargingPhaseControl } from '../homeRuntime/createChargingPhaseControl';
import { buildDeviceActuator } from './buildDeviceActuator';
import { requireDeviceManager } from './contextGuards';
import { isExternalOffHeldForObservedDevice } from '../../lib/planInput/externalOffHoldProjection';
import type CapacityGuard from '../../lib/power/capacityGuard';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import { PlanExecutor } from '../../lib/executor/planExecutor';
import type { StorageLaneBinding } from '../../lib/ports/batteryControlOwner';
import type { InverterCurtailmentLane } from '../../lib/ports/inverterControl';
import type { EvDischargeHoldLane } from '../../lib/ports/evDischargeHold';
import { createPlanEngineState } from '../../lib/plan/planState';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import type { Actuator } from '../../lib/actuator/deviceActuator';
import type { AppContext } from '../../lib/app/appContext';
import type { PlanEngine } from '../../lib/plan/planEngine';
import type { HomeScope } from '../homeRuntime/homeScope';
import { ComposedPlanEngine } from './composedPlanEngine';
import { bindTemperatureSetpoints } from './temperatureSetpointsSeam';

export type CreatePlanEngineOptions = {
  /**
   * The home's capacity guard, injected by value. Both wiring paths now
   * construct it before the plan engine, so the planner cannot be handed an
   * absent one — there is no accessor to return `undefined` from.
   */
  capacityGuard: CapacityGuard;
  getPreparedModeTargets: Parameters<typeof bindTemperatureSetpoints>[2];
  reportActivePreparation?: Parameters<typeof bindTemperatureSetpoints>[3];
  /**
   * This home's point-of-use actuation fence. When true, every device write
   * no-ops at the single actuator seam. It carries the conditions that can
   * change DURING an apply — a home torn down, its meter source epoch
   * replaced, its prepared plan generation superseded — which the once-per-
   * build gates cannot catch: a plan can be superseded between its first SDK
   * write and its tenth.
   *
   * It carries no membership knowledge. Which devices are this home's is
   * settled when the plan is built (`filterDevicesForHome`), and a device that
   * moves home afterwards is handled by re-planning both homes, not by
   * second-guessing the plan at the write.
   */
  isActuationFenced: (deviceId: string) => boolean;
  /**
   * The storage lane's binding: Main's battery control owner, or `none` for a
   * meter area, which plans and commands no battery.
   */
  storageLane: StorageLaneBinding;
  /**
   * The inverter lane's binding: Main's price-driven curtailment, built by
   * Main's wiring over its own fenced actuator, or the `NO_INVERTER_*` lane
   * for a meter area, which is capacity-only.
   */
  inverters: InverterCurtailmentLane;
  evDischargeHold?: EvDischargeHoldLane;
  /** The app's one record of drift corrections; this home's commands feed it (`lib/executor/controlContest.ts`). */
  controlContests: ControlContestRecording;
  getChargingPhasePauseTarget: (deviceId: string) => ChargingPhasePauseTarget | undefined;
};

export type PlanEngineCompositionResult = {
  planEngine: PlanEngine;
  actuationHydration: import('../../lib/ports/actuationHistory').ActuationHydration;
  lifecycleFallbackPort: NonNullable<AppContext['lifecycleFallback']>;
};

/**
 * Wrap an actuator so every `apply` no-ops (requested:false, `base` untouched)
 * while `isFenced()` is true. An in-flight continuation cannot issue a device
 * write after its execution posture changes.
 */
export const createFencedActuator = (
  base: Actuator,
  isFenced: (deviceId: string) => boolean,
): Actuator => ({
  hasChargerCurrentHandoff: base.hasChargerCurrentHandoff?.bind(base),
  getNativeRelayBinding: base.getNativeRelayBinding?.bind(base),
  canTurnOnDevice: base.canTurnOnDevice.bind(base),
  resolveTemperatureTarget: base.resolveTemperatureTarget.bind(base),
  apply: async (command) => {
    const blocked = () => isFenced(command.deviceId);
    if (blocked()) return { requested: false, reason: 'command_unavailable' };
    try {
      return await withDeviceWriteFence(blocked, () => base.apply(command));
    } catch (error) {
      if (error instanceof DeviceWriteSuperseded) return { requested: false, reason: 'command_unavailable' };
      throw error;
    }
  },
});

export function createPlanEngineComposition(
  ctx: AppContext,
  scope: HomeScope,
  options: CreatePlanEngineOptions,
): PlanEngineCompositionResult {
  // Assert the device manager first so its absence surfaces the canonical
  // "DeviceTransport must be initialized" error. buildDeviceActuator only returns
  // null when the device manager is absent, so past this guard the actuator is
  // non-null; the assertion just satisfies the required dep type. The handle
  // is kept only for the devices' confirmation windows, which transport learns:
  // the executor reads devices through `ctx`'s descriptor and observed reads
  // below, never through the transport.
  const deviceManager = requireDeviceManager(ctx);
  const baseActuator = buildDeviceActuator(ctx);
  if (!baseActuator) {
    throw new Error('Device actuator must be initialized before plan engine setup.');
  }
  // The home's own fence, and nothing else. This used to also re-read
  // membership per write and drop the command when the device had since moved
  // home or turned out to be a configured meter — but both were already
  // settled when the plan was built: `filterDevicesForHome` gives a home only
  // its own members and drops every meter, and fails closed to an empty list
  // when ownership cannot be resolved. So those clauses could only ever fire
  // on a plan that was already stale, using home identity as a proxy for
  // staleness. A device that changes home mid-apply is an ordinary
  // reconciliation: the write lands, both homes re-plan, and the next cycle
  // decides from the new membership (owner ruling 2026-09-08).
  const actuator: Actuator = createFencedActuator(baseActuator, options.isActuationFenced);

  // "Leave off until turned on again": resolved HERE rather than per caller so
  // no home can be wired without it — a missing one would silently make the
  // executor's restore carve-out a no-op for that home's devices. Same
  // resolution the producer applies, so plan and executor share one definition
  // of "held".
  const execution = new ExecutionState(options.controlContests);
  const state = createPlanEngineState(Date.now(), (deviceId) => isExternalOffHeldForObservedDevice(
    () => ctx.externalOffHold?.isHeld(deviceId) === true,
    ctx.observer.getObservedRecord(deviceId),
  ), execution);
  const pendingBinaryCommandStore = createPendingBinaryCommandStore(
    execution.pendingBinaryCommands,
    deviceManager.writeAnswerTimes,
    scope.binaryCommandLifecycle,
  );
  // Scope-owned diagnostics recorder, resolved LIVE at engine construction
  // (after `initDeviceDiagnosticsService`): main binds the shared app recorder;
  // a sub-home resolves undefined so its plans never pollute main's per-boot epoch.
  const deviceDiagnostics = scope.getDeviceDiagnostics();
  const structuredLog = ctx.getStructuredLogger('plan');
  const getShedBehavior = (deviceId: string) => ctx.getShedBehavior(deviceId);
  // Policy closures from the scope: the main home binds the live ctx reads; a
  // sub-home capacity bundle binds disabled constants for the PRICE/BUDGET
  // members, so its engine is capacity-only without this factory branching on
  // which home it serves. The mode read (`modes`) is the exception — every home
  // binds its live catalog, because the mode target is the restore anchor (see
  // `homeScope.ts`).
  const pauseRecording = new ChargingPhasePauseRecorder(options.controlContests, (deviceId) => (
    options.getChargingPhasePauseTarget(deviceId)
      ?? { homeId: scope.homeId, pendingCommands: pendingBinaryCommandStore }
  ));
  const chargingPhases = createChargingPhaseControl(ctx, scope, actuator, options.controlContests, pauseRecording);
  const builder = new PlanBuilder({
    getChargingPhasePlanningRead: (nowMs) => chargingPhases.readPlanning(nowMs),
    inverterCurtailment: options.inverters.planner,
    getCapacityDryRun: scope.getCapacityDryRun,
    capacityGuard: options.capacityGuard,
    getCapacitySettings: scope.getCapacitySettings,
    getMainFuse: scope.getMainFuse,
    getPriceOptimizationSettings: scope.getPriceOptimizationSettings,
    getInferredSurplusKw: scope.getInferredSurplusKw,
    getNetBeforeDevicesKw: scope.getNetBeforeDevicesKw,
    getStorageDischargeObservations: scope.getStorageDischargeObservations,
    // The same hold, recorded at the one moment PELS releases a standing
    // posture of its own on an observed-off device.
    leaveOffOnRelease: (deviceId) => ctx.externalOffHold?.holdOnRelease(deviceId) ?? 'unavailable',
    getPowerTracker: scope.getPowerTracker,
    getDailyBudgetSnapshot: scope.getDailyBudgetSnapshot,
    getShedBehavior,
    soleSwitchOffFalls: ctx.flowBacked.soleSwitchOffFalls,
    drawEvidence: ctx.observer,
    deviceDiagnostics,
    structuredLog,
    // Smart-task decoration seam, owned by the scope (`buildMainHomeScope`
    // constructs the DeferredObjectiveDecorationController; a sub-home bundle
    // binds `decorateWithoutDeferredObjectives`, the identity bundle in the
    // seam's own shape).
    decorateDeferredObjectives: scope.decorateDeferredObjectives,
    prepareTemperatureSetpoints: bindTemperatureSetpoints(
      scope, ctx, options.getPreparedModeTargets, options.reportActivePreparation,
    ),
    pendingBinaryCommandStore,
  }, state);
  const executor = new PlanExecutor({
    chargingPhaseOwner: chargingPhases,
    emitDeviceLimitEvent: createDeviceLimitFlowEmitter(
      ctx.homey.flow, (atMs) => getCurrentHourContext(scope.getPowerTracker(), atMs).usedKWh,
    ),
    getHomeDisplayName: scope.getHomeDisplayName,
    // The id is already a plain scope field (a home id cannot change without a
    // new scope), so log correlation needs no extra getter.
    homeId: scope.homeId,
    persistLastControlledMs: scope.persistLastControlledMs,
    // Runtime configuration and observed state come from their respective
    // owners. Device inventory metadata does not enter planner or executor.
    getDeviceConfiguration: (deviceId: string) => ctx.deviceConfiguration.get(deviceId),
    getDeviceConfigurations: () => ctx.deviceConfiguration.getAll(),
    // The RECORD, not the base read: the executor's drift check reads the
    // reported step, measured power and EV state off it. Supplying
    // `getObservedState` here compiles — narrow is assignable to wide, since
    // every cluster field is optional — and would work only for as long as the
    // object stayed physically wider than its type.
    getObservedState: (deviceId: string) => ctx.observer.getObservedRecord(deviceId),
    getRelayShedObservation: (id) => ctx.observer.getRelayShedObservation(id),
    getObservationRevision: () => ctx.observer.getRevision(),
    actuator,
    getPowerTracker: scope.getPowerTracker,
    getCapacityPaceKw: () => builder.computeCapacityPace(),
    // Planner-owned number, resolved here so the executor does not import
    // lib/plan to re-derive it for a log line.
    getShortfallThresholdKw: () => builder.computeShortfallThreshold(),
    getCapacityDryRun: scope.getCapacityDryRun,
    getOperatingMode: () => scope.modes.getOperatingMode(),
    steppedCommandStore: ctx.steppedCommandStore,
    retireStepDown: (deviceId, retirement) => ctx.steppedCommandStore.retireStepDown(deviceId, retirement),
    markSteppedLoadDesiredStepIssued: (params) => ctx.deviceControlHelpers.markSteppedLoadDesiredStepIssued(params),
    trackFlowStepAttempt: ctx.deviceControlHelpers.trackFlowStepAttempt,
    getSteppedLoadCommandSession: (deviceId) => (
      ctx.deviceControlHelpers.getSteppedLoadCommandSession(deviceId)
    ),
    // Scope-owned so the sync targets THIS home's plan service (see HomeScope).
    syncLivePlanStateAfterTargetActuation: scope.syncLivePlanStateAfterTargetActuation,
    deviceDiagnostics,
    pendingBinaryCommandStore,
    storageLane: options.storageLane,
    evDischargeHold: options.evDischargeHold,
    inverterLane: options.inverters.executor,
  }, execution, new PlanExecutionFeedback(state, deviceDiagnostics));
  return {
    planEngine: new ComposedPlanEngine({
      state,
      execution,
      pendingBinaryCommandStore,
      // App-wide, like the profiles they interpret: device ids are globally
      // unique, so every home's settle pass reads the same two stores.
      steppedCommandStore: ctx.steppedCommandStore,
      steppedReportedStore: ctx.steppedReportedStore,
      builder,
      executor,
      chargingPhases,
      deviceDiagnostics,
      structuredLog,
    }),
    lifecycleFallbackPort: executor.getLifecycleFallbackPort(),
    actuationHydration: execution.actuation,
  };
}
