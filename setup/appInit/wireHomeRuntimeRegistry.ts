/**
 * Boot-wiring helpers for the per-home capacity-bundle registry (multi-home
 * R7b). The app holds the registry FIELD and `AppServiceWiring` sets it (its
 * lifetime spans init→uninit); the closures here keep every consumer seam lazy
 * over that field, so each seam is inert before `initHomeRuntimeRegistry` runs
 * and again after `runUninit` clears it:
 *
 * - the settings-handler hooks (`buildHomeRuntimeSettingsHooks`) — suffixed
 *   dirty marks, `homes_config` reconcile, and global source-epoch replacement;
 * - the `AppContext` read port (`buildHomeRuntimeReadPort`) — the settings UI's
 *   already-committed per-home read.
 */
import type { ControlContestRecording } from '../../lib/ports/controlContest';
import type { AppContext } from '../../lib/app/appContext';
import type { HomeModePriorityDevices } from '../../lib/home/homeModeCatalogTypes';
import type { HomeRuntimeReadPort } from '../../lib/home/homeRuntimeRead';
import type { HomeModeCatalog } from '../../lib/home/homeModeCatalog';
import type { HomeMembershipService } from '../../lib/home/homeMembershipService';
import { createHomesStore } from '../../lib/home/homeRegistryStore';
import { createHomeRuntimeRegistry, type HomeRuntimeRegistry } from '../homeRuntime/homeRuntimeRegistry';
import { createModeOwnershipTransfer } from '../homeRuntime/createModeOwnershipTransfer';
import { emitPlanStatusPublishedForApp } from '../settingsUiAppRuntime';

/** Construct the registry and run its boot-time reconcile (empty = inert). */
export const createHomeRuntimeRegistryForApp = (
  ctx: AppContext & HomeModePriorityDevices,
  homeModeCatalog: HomeModeCatalog,
  membership: Pick<HomeMembershipService, 'isSubHomeExecutionReady'>,
  controlContests: ControlContestRecording,
  /** The month peaks the polled meters report; each area reads its own meter's. */
  meterMonthlyPeaks: Parameters<typeof createHomeRuntimeRegistry>[6],
  /** The app's Alerts list, which hears every area's immediate peak demand alert. */
  shortfallAlertTimeline: Parameters<typeof createHomeRuntimeRegistry>[7],
): HomeRuntimeRegistry => {
  const registry = createHomeRuntimeRegistry(
    ctx,
    homeModeCatalog,
    membership,
    createHomesStore(ctx.homey.settings),
    createModeOwnershipTransfer(ctx, homeModeCatalog),
    controlContests,
    meterMonthlyPeaks,
    shortfallAlertTimeline,
  );
  registry.reconcile();
  return registry;
};

/**
 * The per-home read port published on `AppContext`. `HomeRuntimeRegistry`
 * already implements the port, so this exists for one reason: `AppContext` must
 * not hold a REFERENCE to the registry. Assigning it directly would put an
 * object carrying `reconcile`, `teardownAll` and `routeMeterReadings` on the
 * shared context, one cast away from any consumer; this closure exposes exactly
 * `readHome` and nothing else.
 *
 * Lazy over the wiring field, like the seams above it: with no registry —
 * before `initHomeRuntimeRegistry`, or after `runUninit` cleared it — there are
 * no committed per-home values, so the port reports `unavailable`. That is the
 * producer classifying its own state, not a defaulted business value; no
 * fabricated plan, tracker or scalar can reach a consumer through this seam.
 */
export const buildHomeRuntimeReadPort = (
  // Typed as the PORT, not the registry: this seam needs nothing else from it,
  // and `HomeRuntimeRegistry implements HomeRuntimeReadPort` proves the source.
  getRegistry: () => HomeRuntimeReadPort | undefined,
): HomeRuntimeReadPort => ({
  readHome: (homeId) => getRegistry()?.readHome(homeId) ?? { state: 'unavailable' },
});

/**
 * The WebView hears every home's status publish over realtime, the way it
 * hears a tracker persist: the status lives in memory
 * (`AppContext.planStatuses`), so there is no `settings.set` echo to carry a
 * home's freshness. Subscribed once, before the first plan can build; the
 * registry dies with the app, so there is nothing to unsubscribe at uninit.
 */
export const wirePlanStatusRealtime = (
  planStatuses: AppContext['planStatuses'],
  homey: AppContext['homey'],
  onError: (message: string, error: Error) => void,
): void => {
  planStatuses.subscribe((homeId) => {
    emitPlanStatusPublishedForApp(homey, homeId, onError);
  });
};

/** The settings-handler hooks (contract: `SettingsHandlerDeps.onHomeScopedSettingChanged`). */
export const buildHomeRuntimeSettingsHooks = (
  getRegistry: () => HomeRuntimeRegistry | undefined,
): {
  onHomeScopedSettingChanged: (baseKey: string, homeId: string) => void;
  reconcileHomeRuntimes: () => void;
  onHomeRuntimePowerSourceObserved: () => void;
  onHomeRuntimePowerSourceChanged: () => void;
  rebuildHomeRuntimePlansForModeChange: () => void;
  rebuildAllHomeRuntimePlansForDeviceControlChange: () => void;
} => ({
  onHomeScopedSettingChanged: (baseKey, homeId) => getRegistry()?.onHomeScopedSettingChanged(baseKey, homeId),
  reconcileHomeRuntimes: () => getRegistry()?.reconcile(),
  onHomeRuntimePowerSourceObserved: () => getRegistry()?.observePowerSourceChange(),
  onHomeRuntimePowerSourceChanged: () => getRegistry()?.onPowerSourceChanged(),
  rebuildHomeRuntimePlansForModeChange: () => getRegistry()?.onModeSettingsChanged(),
  rebuildAllHomeRuntimePlansForDeviceControlChange: () => (
    getRegistry()?.onDeviceControlSettingsChanged()
  ),
});
