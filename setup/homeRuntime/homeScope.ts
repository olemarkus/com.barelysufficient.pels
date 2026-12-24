import type { SmartTaskAppContext } from '../appInit/runtimeUserObjectives';
import type { ReadTaskBudgetExemptions } from '../../lib/ports/taskBudgetExemption';
/**
 * Per-home closure bundle for the plan factories
 * (`setup/appInit/createPlanEngine.ts`, `setup/appInit/createPlanService.ts`)
 * and, through them, for `createHomePlanRuntime.ts`. It is also what
 * `createHomeCapacityGuard.ts` reads a home's scalars, tracker, id and display
 * name from, so the guard never asks which home it serves either.
 *
 * Today the app runs exactly one always-on home (`MAIN_HOME_ID`); the
 * factories used to hardwire singleton closures over `AppContext`. `HomeScope`
 * lifts those closures into an injected bundle so multi-home wiring can
 * construct N engines/services, each with per-home closures, without touching
 * the factories again. `buildMainHomeScope` keeps the same live `ctx` reads and
 * the same unsuffixed settings keys (`homeScopedSettingsKey` is the identity for
 * the main home). It used to reproduce the pre-refactor closures byte-for-byte;
 * that stopped when Main's `pels_status` gained its own actuation posture, which
 * is what "omitted means the main home" was costing everywhere else.
 *
 * R7b adds the POLICY block: the price/objective/surplus closures the
 * factories previously read straight off `ctx`. The main home binds them to
 * those same ctx reads (byte-identical); a sub-home capacity bundle
 * (`setup/homeRuntime/createHomeCapacityBundle.ts`) binds disabled constants —
 * sub-homes are STRICTLY capacity-only (no daily budget, no price
 * optimization, no smart-task decoration).
 *
 * "Capacity-only" is a claim about POLICY INPUTS, not about the write surface:
 * the operating mode and mode-target members bind live for every home, so a
 * sub-home does issue `set_temperature` writes to hold a member at its mode
 * target with no capacity pressure at all — exactly as main does. That is the
 * restore anchor; see `getModeDeviceTargets` below.
 */
import type { MainTaskEvaluationSource } from '../appInit/taskEvaluationSource';
import {
  requireBatteryControl, requireHomeMembership, requirePlanService, requirePriceCoordinator,
} from '../appInit/contextGuards';
import { projectStorageDischargeObservations }
  from '../../lib/planInput/storageObservation';
import { bindBatteryEvHoldDecoration } from '../../lib/planInput/batteryEvHoldDecoration';
import { createMainBatteryEvHold, mainStorageLane } from '../appInit/createBatteryControl';
import type { HomeId } from '../../lib/power/capacitySettingsStore';
import type { MeterSilenceMonitor } from '../../lib/power/meterSilence';
import type { PendingTargetObservationSource, PlanInputDevice } from '../../lib/plan/planTypes';
import { PriceLevel } from '../../lib/price/priceLevels';
import { decorateWithoutDeferredObjectives } from '../../lib/plan/planBuilderDecoration';
import type { PelsStatus } from '../../lib/plan/pelsStatus';
import type { PlanBuilderDeps } from '../../lib/plan/planBuilder';
import type { PriceOptimizationSettings } from '../../lib/price/priceOptimizer';
import type { DeviceDiagnosticsService } from '../../lib/diagnostics/deviceDiagnosticsService';
import type { AppContext } from '../../lib/app/appContext';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { PowerTrackerState } from '../../lib/power/trackerTypes';
import type { HomeBatteryControlCapability } from '../../packages/contracts/src/types';
import type { HomeBatteryDelivery } from '../../lib/ports/batteryControlOwner';
import type { ModePriorityOrder } from '../../packages/shared-domain/src/settings/modePriorities';
import type { BinaryCommandLifecycleListener } from '../../lib/observer/pendingBinaryCommands';
// Direct file imports (not the `setup/appInit.ts` barrel): the barrel also
// exports the plan factories, which import this module — going through the
// barrel would create a module cycle.
import { buildHomePlanDevices } from './planDevicePrePass';
import {
  DeferredObjectiveDecorationController,
} from '../../lib/objectives/deferredObjectives';
import type { SmartTaskCycleRecord } from '../../lib/objectives/deferredObjectives/smartTaskCycleRecord';
import { HOMES_MAIN_HOME_NAME } from '../../packages/shared-domain/src/homeNames';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import { createHeldCapacityLimitRead } from '../../lib/power/heldCapacityLimit';
import { readMainDailyBudgetSnapshot, readMainFuse, readMainHeldPowerLimits } from './mainLimitReads';
import type { MeterMonthlyPeak } from '../../lib/power/meterMonthlyPeak';
import { createHomeCommandReachability } from './createHomeCommandReachability';
import { createHomeSignalWriters } from './homeSignalWriters';
import { buildStarvedRescueDevices } from '../appInit/smartTaskHomeScope';
import { selectRescuableDeviceIds } from '../../packages/shared-domain/src/starvationRescueShared';
import type { ShutdownLatch } from '../../lib/utils/shutdownLatch';

/**
 * The policy members of a capacity-only home (a meter area). No price
 * optimization and no price level, so its status reads UNKNOWN. No surplus term, no
 * storage discharge and no per-device price settings. No smart tasks either
 * (multi-home v1 defers them per home), so the decoration seam is the identity
 * one, named rather than omitted.
 */
export const CAPACITY_ONLY_SCOPE_POLICY = {
  getPriceOptimizationEnabled: () => false,
  getCurrentHourPriceLevel: () => PriceLevel.UNKNOWN,
  getInferredSurplusKw: () => 0,
  getNetBeforeDevicesKw: () => null,
  getStorageDischargeObservations: () => new Map(),
  getPriceOptimizationSettings: () => ({}),
  decorateDeferredObjectives: decorateWithoutDeferredObjectives,
} satisfies Partial<HomeScope>;

/**
 * A meter area's held limits for its scope (`lib/power/heldCapacityLimit.ts`):
 * its own resolved scalars against its own tracker's and its own meter's month
 * peak. Main resolves the same way through `getCurrentMonthCapacityPeak`.
 */
export const createHomeHeldPowerLimitsRead = (
  ctx: Pick<AppContext, 'getTimeZone'>,
  readScalars: () => CapacityScalarSettings,
  readTracker: () => PowerTrackerState,
  readMeterPeak: () => MeterMonthlyPeak | null,
): HomeScope['getCapacitySettings'] => createHeldCapacityLimitRead({
  readScalars,
  readTracker,
  readMeterPeak,
  readTimeZone: () => ctx.getTimeZone(),
});

/**
 * The closure bundle one home hands to its plan engine/service factories.
 * Every member is a live closure (re-read on each call), matching the
 * pre-existing wiring semantics.
 */
export type HomeScope = {
  homeId: HomeId;
  /**
   * This home's user-facing name, resolved by the producer. The alert
   * dispatcher uses it as the `home` token on both global hard-cap Flow
   * triggers (`capacity_shortfall` and `capacity_shortfall_sustained`), so a
   * Flow can tell which part of the home ran out of managed load
   * instead of every home firing an indistinguishable empty payload. Main binds
   * the canonical "Main home" label; a sub-home binds its meter-area name.
   */
  getHomeDisplayName: () => string;
  // The limits live control holds (`lib/power/heldCapacityLimit.ts`), read by
  // this home's plan engine, capacity guard and shortfall alerts. For the MAIN
  // home they resolve over live reads of the in-memory snapshot
  // (settings-handler maintained); sub-home scopes (R7b) back them with a
  // per-home `CapacitySettingsStore` as their ONLY capacity source.
  getCapacitySettings: PlanBuilderDeps['getCapacitySettings'];
  /** Main's fuse from its settings store; a meter area has none (`capacitySettingsStore`). */
  getMainFuse: PlanBuilderDeps['getMainFuse'];
  getCapacityDryRun: PlanBuilderDeps['getCapacityDryRun'];
  /**
   * The owner's Simulation setting for this home, for presentation: what the
   * cards call simulated is what the owner switched to simulation, the same flag
   * the Overview hero reads. A transient write fence is not a simulation.
   */
  readSimulationSetting: () => boolean;
  getPowerTracker: PlanBuilderDeps['getPowerTracker'];
  /**
   * This home's 10-minute meter-silence monitor (`lib/power/meterSilence.ts`):
   * `createPlanService` composes its block into the plan-build gate, and the
   * freshness escalation drives its one shed pass. Main binds the ctx-owned
   * instance; a bundle binds its own over the per-home tracker.
   */
  getMeterSilenceMonitor: () => MeterSilenceMonitor;
  getDailyBudgetSnapshot: PlanBuilderDeps['getDailyBudgetSnapshot'];
  /** Active planned devices with a unique, gap-free relative priority in this home. */
  getPlanDevices: () => PlanInputDevice[];
  /**
   * Whether PELS can drive this home battery now, for its card
   * (`BatteryControlOwner.readControlCapability`). Main binds its battery
   * control owner; a meter area controls no battery, so it answers
   * `not_battery`.
   */
  readBatteryControlCapability: (deviceId: string) => HomeBatteryControlCapability | 'not_battery';
  /**
   * Whether this home battery follows PELS's setpoints, for its card
   * (`BatteryControlOwner.readDelivery`). A meter area drives no battery, so
   * it answers `following`.
   */
  readBatteryDelivery: (deviceId: string) => HomeBatteryDelivery;
  binaryCommandLifecycle: BinaryCommandLifecycleListener;
  disposeBinaryCommandReachability: () => void;
  // Signal writers: this home's rows in the last-controlled store, and its
  // status in the in-memory registry under this home's id.
  persistLastControlledMs: (lastControlledMs: Record<string, number>) => void;
  publishPelsStatus: (status: PelsStatus) => void;
  // ---- Policy block (R7b) ----
  // Main binds live ctx reads; sub-home scopes bind disabled constants so
  // their engines collapse to pure capacity control.
  getPriceOptimizationEnabled: () => boolean;
  // Both current-hour price flags from ONE combined-series build; see
  // `PriceService.getCurrentHourPriceLevel`.
  getCurrentHourPriceLevel: () => PriceLevel;
  /** Inferred curtailed-surplus term (kW, >= 0) for the surplus allocator. 0 is
   *  the whole of "nothing to absorb": a home with no estimator, an estimator
   *  declining to claim, and a measured nothing spare are one answer here. */
  getInferredSurplusKw: PlanBuilderDeps['getInferredSurplusKw'];
  /** Main's estimate without a whole-home meter; a meter area always has its meter. */
  getNetBeforeDevicesKw: PlanBuilderDeps['getNetBeforeDevicesKw'];
  getStorageDischargeObservations: PlanBuilderDeps['getStorageDischargeObservations'];
  // Policy stragglers lifted onto the scope so a sub-home's capacity-only engine
  // no longer inherits MAIN's raw ctx reads. Main binds the identical current
  // reads (byte-identical); sub-home scopes bind neutral constants for the
  // PRICE/BUDGET members — but NOT for the two mode members below.
  /** Per-device price-opt config; feeds the surplus allocator + temperature surplus-absorb. Sub-homes bind `{}`. */
  getPriceOptimizationSettings: () => Record<string, PriceOptimizationSettings>;
  /**
   * Active operating mode driving `mode_device_targets`. EVERY home binds the
   * live read — do NOT neutralize this for a sub-home (see below).
   */
  getOperatingMode: () => string;
  /**
   * Mode→device desired-target map. EVERY home binds the live read, because the
   * mode target is the **restore anchor**, not a price/budget policy input.
   * Binding `{}` for a sub-home (as this contract used to require) made
   * the kept setpoint (`lib/thermostat/temperatureSetpoints.ts`) fall back to the device's live
   * setpoint for every device instead of only the boot window; while shed
   * that reading IS the shed setpoint, so on release `plannedTarget` equalled
   * `currentTarget`, the executor dropped the write, and an area temperature
   * device stayed cold indefinitely. Price optimization and surplus absorb are gated
   * independently by `getPriceOptimizationSettings`: both require a per-device
   * config entry, and an empty map has none, so binding these live does not
   * widen policy.
   */
  getModeDeviceTargets: () => Record<string, Record<string, number>>;
  // ---- UI / side-effect singletons (R7b Cluster B) ----
  // Three surfaces `createPlanService` used to bind straight to `ctx` for every
  // home. Main binds the live read (byte-identical); a sub-home neutralizes so
  // its capacity-only plan never drives MAIN's user-facing channels.
  /** Whether this home drives the shared settings-UI realtime channel (`plan_updated`). Main true; sub-homes false. */
  emitsUiRealtime: boolean;
  /**
   * Per-boot diagnostics recorder, resolved LIVE (main: the shared app
   * recorder; sub-homes: `undefined` — no cross-home pollution). A live getter,
   * NOT a captured value: `buildMainHomeScope` runs in the `AppServiceWiring`
   * constructor, BEFORE `initDeviceDiagnosticsService` sets
   * `ctx.deviceDiagnosticsService`; a frozen value would strand the main engine
   * and service on `undefined` (no starvation, no plan-diagnostics observation).
   * The engine/service read this at their own construction (`initPlanRuntime`),
   * which runs AFTER diagnostics init, so the getter resolves the real recorder.
   */
  getDeviceDiagnostics: () => DeviceDiagnosticsService | undefined;
  /**
   * The Overview's rescue gate for this home's published plan. Main reads the
   * live starved list; a meter area binds none, since the rescue lane (a
   * budget-exempt smart task) is the Main home's.
   */
  readStarvationRescuableDeviceIds: () => string[];
  /**
   * Smart-task decoration seam. A capacity-only home binds
   * `decorateWithoutDeferredObjectives` (the identity bundle in the seam's own
   * shape) — how sub-home bundles stay smart-task-free without the engine
   * branching on which home it serves. It used to say that by omitting the
   * member and letting the builder's own fallback fire, which made "this home
   * has no smart tasks" indistinguishable from "nobody wired this home".
   */
  decorateDeferredObjectives: PlanBuilderDeps['decorateDeferredObjectives'];
  /**
   * Post-actuation live-plan-state sync, targeting THIS home's plan service
   * (main: the app's inline-sync delegator; sub-home bundles: a late-bound
   * closure over the bundle's own service — syncing main's would touch the
   * wrong plan). Every home binds one.
   */
  syncLivePlanStateAfterTargetActuation: (source: PendingTargetObservationSource) => boolean | void;
};

/**
 * The main home's scope: closures over the `ctx` fields and the unsuffixed
 * settings keys the factories hardwired before this bundle existed. It used to
 * reproduce them byte-for-byte, and that identity was the point — but it is
 * also what let "a member omitted" mean "the main home" everywhere else in this
 * lane. Main's `pels_status` now carries its own actuation posture like every
 * other home's, and its posture flips force a status write the same way.
 *
 * `shutdown` is Main's teardown edge (the app's latch, tripped first in
 * uninit), fencing the persisted-signal writers exactly as a meter area's
 * bundle fences its own.
 * `isHomeWideFenced` is the cycle-stable half of Main's actuation fence, folded
 * into the effective dry-run for the same reason a meter area folds its
 * membership and source-epoch gates into `SubHomeRuntime.isEffectiveDryRunForExecution`.
 */
/**
 * Main's scope plus its smart-task owner reads: effective budget exemptions
 * for accounting and the latest cycle decision for diagnostics reports.
 */
export type MainHomeScope = HomeScope & {
  readSmartTaskCycle: (deviceId: string) => SmartTaskCycleRecord | undefined;
  readPreparedTemperatureC: (deviceId: string, nowMs: number) => number | null;
  readTaskBudgetExemptions: ReadTaskBudgetExemptions;
};

export function buildMainHomeScope(
  ctx: SmartTaskAppContext,
  taskEvaluationSource: MainTaskEvaluationSource,
  getPrioritiesForDevices: (deviceIds: readonly string[], isLastResort?: (id: string) => boolean) => ModePriorityOrder,
  getOperatingMode: () => string,
  getModeDeviceTargets: () => Record<string, Record<string, number>>,
  shutdown: ShutdownLatch,
  isHomeWideFenced: () => boolean,
): MainHomeScope {
  const homeId: HomeId = MAIN_HOME_ID;
  // Smart-task controller: lives in the app-wiring layer so the planner engine
  // (lib/plan) imports nothing from lib/objectives. The engine receives only the
  // opaque `decorateDeferredObjectives` closure below, keeping the planner's
  // input path free of smart-task imports. Lifecycle fallback reaches the
  // executor through a separate setup-wired port. Constructed here
  // (the scope build site) so a sub-home scope can omit it wholesale; every
  // source member is a lazy getter, so building it before the price/plan
  // services exist is safe.
  const deferredObjectiveController = new DeferredObjectiveDecorationController(
    taskEvaluationSource,
    taskEvaluationSource.readTrustedObjectiveSettings,
    (deviceId) => ctx.observedTemperatureModeUpdates.hasTemperatureHold(deviceId),
  );
  const readHomeDevices = () => requireHomeMembership(ctx).filterDevicesForHome(ctx.getDeviceSurfaces(), homeId);
  const batteryEvHold = createMainBatteryEvHold(ctx);
  const binaryCommandReachability = createHomeCommandReachability(ctx, homeId, (trigger) => {
    void requirePlanService(ctx).rebuildPlanFromCache(trigger);
  });
  return {
    homeId,
    getHomeDisplayName: () => HOMES_MAIN_HOME_NAME,
    // Shared with Main's meter-silence monitor (`mainLimitReads.ts`).
    getCapacitySettings: () => readMainHeldPowerLimits(ctx),
    getMainFuse: () => readMainFuse(ctx),
    // The EFFECTIVE dry-run, the same composition a meter area makes: the
    // owner's persisted intent OR a home-wide fence that holds for the whole
    // cycle (torn down, ownership not yet trustworthy). Main used to publish
    // and gate on the persisted flag alone, leaving its readiness fence at the
    // actuator seam only — so it dispatched writes that were then dropped, and
    // `pels_status.dryRunEffective` read "active" for a home that could not
    // actuate. Nothing new is blocked: every one of these already answered
    // `requested: false` at the write seam. The block just moves to where the
    // executor can see it, which is also where the status can report it.
    getCapacityDryRun: () => ctx.capacityDryRun || isHomeWideFenced(),
    readSimulationSetting: () => ctx.capacityDryRun,
    getPowerTracker: () => ctx.powerTracker,
    getMeterSilenceMonitor: () => ctx.meterSilenceMonitor,
    getDailyBudgetSnapshot: () => readMainDailyBudgetSnapshot(ctx),
    getPlanDevices: () => {
      // Runtime configuration and accepted Observer records are joined before
      // projection. This also runs the shared external-off release sweep,
      // learned-peak prune, membership complement and planned-set filter; see
      // `buildHomePlanDevices`.
      return buildHomePlanDevices(ctx, homeId, {
        surplusPostureEnabled: true,
        // Main's battery control owner: its startup step runs before the plan
        // stack, so a plan input read finds it built.
        storage: mainStorageLane(ctx),
        getPrioritiesForDevices,
        projectCommandability: binaryCommandReachability.project,
        pruneCommandability: binaryCommandReachability.prune,
        clearRecentBinaryOffCommand: (deviceId, observedOnAtMs) => (
          ctx.planEngine?.clearRecentBinaryOffCommand(deviceId, observedOnAtMs)
        ),
      });
    },
    // Built by its startup step before the plan stack reads a card.
    readBatteryControlCapability: (deviceId) => requireBatteryControl(ctx).readControlCapability(deviceId),
    readBatteryDelivery: (deviceId) => requireBatteryControl(ctx).readDelivery(deviceId),
    binaryCommandLifecycle: binaryCommandReachability.lifecycle,
    disposeBinaryCommandReachability: binaryCommandReachability.dispose,
    // Main has a teardown edge like any other home: `runUninit` trips the
    // shutdown latch as its FIRST statement, to "close the final Main write
    // seam before any awaited or synchronous cleanup". Its persisted
    // writers were the one Main component that did not read that signal —
    // `mainTracker` already does — so a rebuild continuation dispatched before
    // uninit could still publish a status and, worse, write the
    // last-controlled rows the next boot hydrates from.
    ...createHomeSignalWriters(ctx, homeId, () => shutdown.isStopped()),
    getPriceOptimizationEnabled: () => requirePriceCoordinator(ctx).getPriceOptimizationEnabled(),
    getCurrentHourPriceLevel: () => requirePriceCoordinator(ctx).getCurrentHourPriceLevel(),
    // Late-bound closure: the curtailment estimator is wired post-startup
    // (`wireCurtailmentSurplus`), after the engine exists. A home whose
    // estimator has not been wired yet has 0 kW of inferred surplus, which is
    // the same fail-closed nothing the estimator itself reports when it
    // declines to claim a term.
    getInferredSurplusKw: () => ctx.getCurtailedSurplusKw?.() ?? 0,
    getNetBeforeDevicesKw: (nowMs) => ctx.surplusPool.estimateNetBeforeDevicesKw(nowMs),
    getStorageDischargeObservations: () => projectStorageDischargeObservations(
      readHomeDevices(), (deviceId) => requireBatteryControl(ctx).readControlCapability(deviceId),
    ),
    // Policy stragglers — the EXACT ctx reads `createPlanEngine`/`toPlanDevice`
    // hardwired before this lift. Byte-identical for the main home.
    getPriceOptimizationSettings: () => ctx.priceOptimizationSettings,
    getOperatingMode,
    getModeDeviceTargets,
    decorateDeferredObjectives: bindBatteryEvHoldDecoration(
      deferredObjectiveController, batteryEvHold, readHomeDevices,
    ),
    readSmartTaskCycle: (deviceId) => deferredObjectiveController.readLatestCycle(deviceId),
    readPreparedTemperatureC: (id, nowMs) => deferredObjectiveController.readPreparedTemperatureC(id, nowMs),
    readTaskBudgetExemptions: (nowMs) => deferredObjectiveController.readBudgetExemptions(nowMs),
    syncLivePlanStateAfterTargetActuation: (source) => ctx.syncLivePlanStateAfterTargetActuation(source),
    // UI / side-effect singletons — the EXACT ctx reads `createPlanService`
    // hardwired. Byte-identical for the main home.
    emitsUiRealtime: true,
    getDeviceDiagnostics: () => ctx.deviceDiagnosticsService,
    readStarvationRescuableDeviceIds: () => selectRescuableDeviceIds(buildStarvedRescueDevices(ctx)),
  };
}
