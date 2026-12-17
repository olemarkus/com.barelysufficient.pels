import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import type { AppContext } from '../../lib/app/appContext';
import type { PlanService } from '../../lib/plan/planService';
import { readAcceptedFixedPreparationTargets } from '../../lib/plan/planDevices';
import type { FlowHomeyLike } from '../../lib/utils/types';

/**
 * AppContext dependency-presence guards. Each `require*` asserts that a service
 * the wiring order is supposed to have already constructed is actually present,
 * surfacing the canonical "must be initialized" error at the wiring seam rather
 * than a downstream `undefined` dereference. Shared by the service factories and
 * the flow-card registrar.
 */

export function requireDeviceManager(ctx: Pick<AppContext, 'deviceManager'>) {
  if (!ctx.deviceManager) {
    throw new Error('DeviceTransport must be initialized before use.');
  }
  return ctx.deviceManager;
}

/**
 * Device→home membership. `AppContext.homeMembership` is optional for real
 * reasons — Main's mode catalog reads it before `initHomeMembership`, and
 * `runUninit` clears it as a shutdown kill switch — so this is for a caller
 * whose whole lifetime sits inside membership's, where absence is a wiring bug.
 */
export function requireHomeMembership(
  ctx: Pick<AppContext, 'homeMembership'>,
): NonNullable<AppContext['homeMembership']> {
  if (!ctx.homeMembership) {
    throw new Error('HomeMembership must be initialized before use.');
  }
  return ctx.homeMembership;
}

/** Built by the `initPlanRuntime` step before Main's plan service, so every plan service finds it. */
export function requireSnapshotWarmupGate(ctx: AppContext): NonNullable<AppContext['snapshotWarmupGate']> {
  if (!ctx.snapshotWarmupGate) {
    throw new Error('SnapshotWarmupGate must be initialized before plan service setup.');
  }
  return ctx.snapshotWarmupGate;
}

/**
 * The ONE PlanService presence guard. `AppContext.planService` is optional only
 * because of an initialisation cycle — `createPlanService(ctx, …)` needs the
 * context that holds the field — so every consumer that runs after
 * `AppServiceWiring.initPlanRuntime` reads a value that is always there. Three
 * separate files had each redeclared this guard with its own message; they now
 * all call this one, which is why the message names no particular seam.
 *
 * Use it wherever a throw is the honest answer: a caller that runs after
 * `initPlanRuntime` and can surface an error. Where a caller is a fire-and-forget
 * `void` on a lane that is live earlier than that, use {@link resolvePlanService}
 * — a synchronous throw out of `void fn()` cannot be caught by the `.catch` the
 * call site appears to have.
 */
export function requirePlanService(ctx: Pick<AppContext, 'planService'>): PlanService {
  if (!ctx.planService) {
    throw new Error('PlanService must be initialized before use.');
  }
  return ctx.planService;
}

export const readAcceptedFixedPreparation = (ctx: Pick<AppContext, 'planService'>) => (
  readAcceptedFixedPreparationTargets(requirePlanService(ctx).getLatestPlanSnapshot())
);

/**
 * The plan service as an explicit semantic result, for lanes that can genuinely
 * run before `initPlanRuntime`.
 *
 * The observed-state lane no longer needs this — its plan-dependent listeners
 * were moved into their own startup step (`subscribePlanObservedState`) after
 * `initPlanRuntime`. The target-power reachability lane still does: its snapshot
 * mutation hook is bound with the transport during `initDeviceManager`, and it
 * requests the owning home's rebuild through a fire-and-forget `void` call. A
 * `requirePlanService` there throws SYNCHRONOUSLY, so it escapes past the
 * `.catch` chained to the call and out of the `void`, with nothing able to
 * handle it. Callers branch on this union and answer `not_wired` with a
 * completed no-op instead.
 */
export type PlanServiceResolution =
  | { state: 'ready'; planService: PlanService }
  | { state: 'not_wired' };

export function resolvePlanService(ctx: AppContext): PlanServiceResolution {
  const planService = ctx.planService;
  if (!planService) return { state: 'not_wired' };
  return { state: 'ready', planService };
}

/**
 * The price coordinator, which owns the combined-prices reader every price
 * consumer reads through. Built at the `initPriceCoordinator` boot step, before
 * any of them.
 */
export function requirePriceCoordinator(ctx: AppContext): NonNullable<AppContext['priceCoordinator']> {
  if (!ctx.priceCoordinator) {
    throw new Error('PriceCoordinator must be initialized before use.');
  }
  return ctx.priceCoordinator;
}

export function requireDeviceDiagnosticsService(ctx: AppContext): NonNullable<AppContext['deviceDiagnosticsService']> {
  if (!ctx.deviceDiagnosticsService) {
    throw new Error('DeviceDiagnosticsService must be initialized before use.');
  }
  return ctx.deviceDiagnosticsService;
}

export function requireDailyBudgetService(ctx: AppContext) {
  if (!ctx.dailyBudgetService) {
    throw new Error('DailyBudgetService must be initialized before use.');
  }
  return ctx.dailyBudgetService;
}

export function requireFlowHomey(ctx: AppContext): FlowHomeyLike {
  const { homey } = ctx;
  if (
    typeof homey.flow?.getTriggerCard !== 'function'
    || typeof homey.flow?.getConditionCard !== 'function'
    || typeof homey.flow?.getActionCard !== 'function'
    || typeof homey.settings?.get !== 'function'
    || typeof homey.settings?.set !== 'function'
  ) {
    throw new Error('Flow card registration requires Homey flow and settings APIs.');
  }
  return homey;
}

/** The Main home's battery control owner, built by its own startup step after the device transport. */
/**
 * "Leave off until turned on again", built with the device transport at the
 * `initDeviceManager` step, before the settings handler and the plan stack.
 */
export function requireExternalOffHold(ctx: AppContext): NonNullable<AppContext['externalOffHold']> {
  if (!ctx.externalOffHold) {
    throw new Error('The external-off hold policy must be initialized before the settings handler setup.');
  }
  return ctx.externalOffHold;
}

export function requireBatteryControl(ctx: AppContext) {
  if (!ctx.batteryControl) {
    throw new Error('Battery control must be initialized before the plan stack and settings handler setup.');
  }
  return ctx.batteryControl;
}

/** A preview can open before Main's plan runtime exists. Only a running service can have a captured decision. */
export function getMainDecisionMode(ctx: Pick<AppContext, 'planService' | 'homey'>) {
  return ctx.planService ? ctx.planService.getOperatingMode() : readHomeOperatingMode(ctx.homey.settings);
}
