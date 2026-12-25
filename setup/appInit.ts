/**
 * Thin composition entry for the app-init wiring. The concrete service
 * factories and registrars live in focused `setup/appInit/` sub-files
 * (one purpose each, per the `setup/` convention); this barrel keeps the
 * public surface the setup façades (`appRuntimeApi.ts`, `appServiceWiring.ts`,
 * `appSmartTaskApi.ts`) and the tests import stable. `app.ts` does not import
 * this barrel — its three `appInit` needs are direct sub-file imports.
 *
 * New boot wiring lands as a new `setup/appInit/` file re-exported here —
 * never as logic in this barrel. Layer conventions (one purpose per file,
 * no lib→setup imports) are authoritative in `setup/AGENTS.md` ("Boot path").
 */
export {
  buildDeferredObjectiveDeviceWriteDeps,
  createDeferredObjectiveActivePlanRecorder,
  createDeferredObjectiveEnergyDelivery,
  flushDeferredObjectiveRecorders,
  requireDeferredObjectiveEnergyDelivery,
  createDeferredObjectivePlanHistoryRecorder,
} from './appInit/deferredRecorders';
export { createDeferredObjectiveLifecycleEmitter } from './appInit/deferredObjectiveLifecycle';
export { subscribePlanObservedState } from './appInit/planObservedStateSubscription';
export {
  requireDeviceManager, requireHomeMembership, requirePlanService, resolvePlanService,
} from './appInit/contextGuards';
export { createDeviceDiagnosticsService } from './appInit/deviceDiagnosticsService';
export { createSupportReports } from './appInit/createSupportReports';
export { createDailyBudgetService } from './appInit/createDailyBudgetService';
export { BATTERY_CONTROL_TEARDOWN_KEY, initMainBatteryControl, mainStorageLane } from './appInit/createBatteryControl';
export { createPlanEngineComposition } from './appInit/createPlanEngine';
export { createMainInverterCurtailment } from './appInit/createMainInverterCurtailment';
export { createPlanService } from './appInit/createPlanService';
export { createPriceCoordinator, createPriceFlowTagPublisher, CurrentPriceLevels } from './appInit/priceServices';
export { registerAppFlowCards } from './appInit/registerAppFlowCards';
export { toPlanDevice } from './appInit/toPlanDevice';

export { createDeyeDischargeHold } from './appInit/createDeyeDischargeHold';
export { bindMainDischargeHold, type MainDischargeHold } from '../lib/executor/mainDischargeHold';

export { UNAVAILABLE_USER_OBJECTIVES } from './appInit/runtimeUserObjectives';
