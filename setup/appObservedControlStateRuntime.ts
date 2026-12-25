import {
  syncExternalOffHoldForDevice,
  toExternalOffHoldObservedDevice,
  type ExternalOffHoldSyncDeps,
  type ExternalOffHoldDetection,
} from '../lib/observer/externalOffHoldDetection';
import type { AppContext } from '../lib/app/appContext';
import type {
  ObservedControlStateChangedEvent,
  ObservedStateChangedEvent,
} from '../lib/ports/observedStateEvents';
import type { HomeId } from '../lib/utils/settingsKeys';
import type { OwningHomeHooks } from './homeRuntime/createHomeCapacityBundle';
import { requirePlanService } from './appInit/contextGuards';

/**
 * Structural slice of the home-runtime registry this consumes (multi-home R7b
 * P1#1). Kept structural so this module needs no value import of
 * `HomeRuntimeRegistry` — the wiring passes the registry (or `undefined` before
 * `initHomeRuntimeRegistry`, and for the no-sub-homes case).
 */
export type OwningHomeRouter = {
  getOwningHomeRouteForDevice: (deviceId: string) => {
    homeId: HomeId;
    hooks: OwningHomeHooks;
  } | undefined;
};

/**
 * What is left of the realtime device lane: an observed control-state change
 * updates the "leave it off until turned on again" hold and clears the owning
 * home's rebuild suppressions, and stops there.
 *
 * It used to queue a plan rebuild as well, behind a 250 ms debounce, a 2 s
 * rebuild floor, and a per-device circuit breaker — all of which existed to make
 * a device event affordable as a trigger for a whole-home capacity decision. It
 * is not one: that decision is about the meter reading, and a rebuild driven by
 * a device event runs against a reading taken before the change. The reading
 * that DOES see it is already on its way, and the plan it builds is a full
 * re-decide (root `AGENTS.md` § Control Flow).
 *
 * The hold itself never needed the rebuild. It is state the PLANNER picks up on
 * its next build (`resolveExternalOffHoldActive` in `lib/planInput/projectPlanInputDevice.ts`)
 * and the executor then respects (`planExecutionDrift.ts`), and the reason the
 * old code rebuilt immediately was to pre-empt the queued reconcile's stale ON
 * command — a command that no longer exists to pre-empt.
 */
export function syncExternalOffHoldForObservation(
  ctx: AppContext,
  event: ObservedControlStateChangedEvent,
  // Owning-home router (R7b P1#1). Main and each sub-home keep their own plan
  // engine, so asking main's about a sub-home device reports "no pending
  // command" for PELS's own write and fabricates a hold. Undefined before the
  // registry is built, and with no sub-homes: main answers.
  router: OwningHomeRouter | undefined,
  detection?: ExternalOffHoldDetection,
): void {
  if (!ctx.externalOffHold) return;
  const subHomeHooks = router?.getOwningHomeRouteForDevice(event.deviceId)?.hooks;
  const observation = {
    pelsEcho: event.pelsEcho,
    deps: {
      policy: ctx.externalOffHold,
      ...buildExternalOffHoldHooks(ctx, subHomeHooks),
    },
    deviceId: event.deviceId,
    observedDevice: toExternalOffHoldObservedDevice(
      ctx.observer.getObservedRecord(event.deviceId),
      ctx.deviceConfiguration.get(event.deviceId),
    ),
    changes: event.changes,
  };
  if (detection) detection.sync(observation);
  else syncExternalOffHoldForDevice(observation);
}

/** Bind the external-off seams to the device's owning home (main when unrouted). */
function buildExternalOffHoldHooks(
  ctx: AppContext,
  subHomeHooks: Pick<OwningHomeHooks, 'hasPendingBinaryCommand' | 'clearRecentBinaryOffCommand'> | undefined,
): Pick<ExternalOffHoldSyncDeps, 'hasPendingBinaryCommand' | 'clearRecentBinaryOffCommand'> {
  return {
    hasPendingBinaryCommand: subHomeHooks?.hasPendingBinaryCommand
      ?? ((deviceId, generation) => (generation === undefined
        ? ctx.planEngine?.hasAttributablePendingBinaryCommand(deviceId) === true
        : ctx.planEngine?.hasAttributablePendingBinaryCommand(deviceId, generation) === true
      )),
    clearRecentBinaryOffCommand: subHomeHooks?.clearRecentBinaryOffCommand
      ?? ((deviceId) => {
        ctx.planEngine?.clearRecentBinaryOffCommand(deviceId);
      }),
  };
}

/**
 * Clear the rebuild suppressions of the home that OWNS this device.
 *
 * Routed for the same reason the hold above is, and with a sharper failure mode:
 * main and each sub-home hold SEPARATE rebuild throttles, so an
 * unrouted write is silent in both directions — main's suppressions are cleared
 * on a house that saw nothing, and the owning home keeps the
 * "nothing is actionable" verdict the moved device just falsified, worth up to
 * the 120 s tight-noop backoff.
 *
 * The invalidation itself is not a rebuild request: see
 * `PlanRebuildThrottle.onObservation` for what it may and may not change.
 */
export function invalidateOwningHomeRebuildSuppression(
  mainRebuildThrottle: AppContext['planRebuildThrottle'],
  deviceId: string,
  router: OwningHomeRouter | undefined,
): void {
  const subHomeHooks = router?.getOwningHomeRouteForDevice(deviceId)?.hooks;
  if (subHomeHooks) {
    subHomeHooks.invalidateRebuildSuppression();
    return;
  }
  mainRebuildThrottle.onObservation();
}

/** Ask the plan of the home that OWNS this device whether its move can change that home's actionable load. */
export function canDeviceChangeOwningHomeActionableLoad(
  ctx: AppContext,
  deviceId: string,
  router: OwningHomeRouter | undefined,
): boolean {
  const subHomeHooks = router?.getOwningHomeRouteForDevice(deviceId)?.hooks;
  if (subHomeHooks) return subHomeHooks.canDeviceChangeActionableLoad(deviceId);
  return requirePlanService(ctx).canDeviceChangeActionableLoad(deviceId);
}

/** Route observation-driven settlement and display refresh to the same device owner. */
export function syncOwningHomeLivePlanState(
  ctx: AppContext,
  event: ObservedStateChangedEvent,
  router: OwningHomeRouter | undefined,
): Promise<boolean> {
  const owner = router?.getOwningHomeRouteForDevice(event.deviceId)?.hooks ?? requirePlanService(ctx);
  return owner.syncLivePlanState(event.source);
}

/** Consume accepted device evidence in its owning home before any queued refresh. */
export function observeOwningHomeDeviceEvidence(
  ctx: AppContext,
  deviceId: string,
  router: OwningHomeRouter | undefined,
): void {
  const owner = router?.getOwningHomeRouteForDevice(deviceId)?.hooks ?? requirePlanService(ctx);
  owner.observeDeviceEvidence(deviceId);
  ctx.deferredObjectiveActivePlanRecorder?.onLiveDeviceObservation(deviceId);
}

export { ExternalOffHoldDetection } from '../lib/observer/externalOffHoldDetection';
