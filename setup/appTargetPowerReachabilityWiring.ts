import type { AppContext } from '../lib/app/appContext';
import { findNextTargetPowerProbe } from '../lib/device/deviceTargetPowerReachabilityOwner';
import { normalizeError } from '../lib/utils/errorUtils';
import { resolvePlanService } from './appInit/contextGuards';
import type { PlanRebuildTrigger } from '../lib/plan/planRebuildTrigger';

/** Connect runtime reachability feedback and clocks without expanding app.ts. */
export const createTargetPowerReachabilityAppWiring = (
  ctx: AppContext,
  // Same reason the wiring's own `rebuildOwningHomePlanForDevice` resolves
  // rather than asserts: the only caller is a fire-and-forget `void`, and this
  // fallback covers an even earlier window — before `AppServiceWiring` has
  // assigned the ctx member at all.
  rebuildOwningHomePlanForDevice = (
    deviceId: string,
    trigger: PlanRebuildTrigger,
  ): Promise<unknown> => {
    const routed = ctx.rebuildOwningHomePlanForDevice?.(deviceId, trigger);
    if (routed) return routed;
    const resolved = resolvePlanService(ctx);
    if (resolved.state !== 'ready') return Promise.resolve();
    return resolved.planService.rebuildPlanFromCache(trigger);
  },
) => ({
  snapshotDeps: {
    reconcileTargetPowerReachability: (snapshot: Parameters<
      AppContext['deviceControlHelpers']['reconcileTargetPowerReachability']
    >[0], nowMs: number) => ctx.deviceControlHelpers.reconcileTargetPowerReachability(snapshot, nowMs),
    getNextTargetPowerProbe: () => findNextTargetPowerProbe(
      ctx.deviceControlSettings.deviceTargetPowerConfigs,
      ctx.deviceConfiguration,
      (deviceId) => ctx.resolveManagedState(deviceId),
      (deviceId) => ctx.isCapacityControlEnabled(deviceId),
      ctx.deviceManager?.evCarOfferLimits.dueRetries() ?? [],
    ),
    rebuildOwningHomePlanForDevice,
    hasPendingTargetPowerProbe: (): boolean => (
      ctx.deviceControlHelpers.hasPendingTargetPowerProbe()
    ),
  },
  onTargetPowerReachabilityApplied: (deviceId: string): void => {
    ctx.snapshotHelpers.scheduleTargetPowerProbe();
    void rebuildOwningHomePlanForDevice(deviceId, 'target_power_reachability_updated')
      .catch((error: unknown) => ctx.getStructuredLogger('devices').error({
        event: 'target_power_reachability_rebuild_failed', deviceId, err: normalizeError(error),
      }));
  },
});
