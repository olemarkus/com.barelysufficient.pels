// The plan-device projection every home runs — main and each sub-home alike.
//
// It lives in one place because the snapshot-scoped steps are shared, not
// home-scoped: they act on the shared observed state and the shared external-off
// hold store, and every one of them is idempotent. Duplicating them per scope is
// how the hold release sweep ended up installed on the main path only, where a
// sub-home rebuilding on its own cadence would never clear a hold whose ON
// arrived by pull — and the next shed in that bundle would strand the device.
//
// Each home supplies its resolved projection policy, hold cleanup and priority
// resolver. This boundary projects the home's current planned set to unique
// relative ranks before either the planner or smart-task clock reads it.

import { createPlanInputProjectionSource } from '../appInit/planInputDeviceProjection';
import { projectPlanInputDevice } from '../../lib/planInput/projectPlanInputDevice';
import { foldChargingInstallations } from '../../lib/planInput/chargingInstallationFold';
import { pruneMissingLearnedPowerPeaks } from '../appInit/devicePowerPeakPrePass';
import { releaseExternalOffHoldsForPlanInput } from '../../lib/planInput/externalOffHoldProjection';
import { isRuntimePlannedPlanDevice } from '../appDeviceSupport';
import type { AppContext } from '../../lib/app/appContext';
import { MAIN_HOME_ID, type HomeId } from '../../lib/utils/settingsKeys';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import type { ToPlanDeviceOptions } from '../appInit/toPlanDevice';
import type { ModePriorityOrder } from '../../packages/shared-domain/src/settings/modePriorities';
import { isPlannableDevice } from '../../lib/plan/planMeteredDevice';

type BuildHomePlanDevicesOptions = ToPlanDeviceOptions & {
  /** Owning-home cleanup for a pull-observed ON after an outside-off hold. */
  clearRecentBinaryOffCommand: (deviceId: string, observedOnAtMs: number) => void;
  /** Remove stale retry state for devices no longer in the runtime configuration. */
  pruneCommandability: (presentDeviceIds: ReadonlySet<string>) => void;
  /** This home's catalog owner returns a complete order for the planned set. */
  getPrioritiesForDevices: (deviceIds: readonly string[], isLastResort?: (id: string) => boolean) => ModePriorityOrder;
};

/**
 * Release any external-off hold whose device is observed back ON
 * (`releaseExternalOffHoldsForPlanInput`), and evict cache entries for devices
 * that are gone.
 *
 * Eviction deliberately sees all configured device IDs: a sub-home member is
 * excluded from the main home's plan input, but it is still present on Homey,
 * so its cached per-device state must survive for the per-home bundles.
 */
const runSnapshotPrePass = (
  ctx: AppContext,
  options: BuildHomePlanDevicesOptions,
): ReturnType<AppContext['getPlanInputSnapshot']> => {
  const snapshot = ctx.getPlanInputSnapshot();
  releaseExternalOffHoldsForPlanInput(
    ctx.externalOffHold, snapshot, ctx.observer, options.clearRecentBinaryOffCommand,
  );
  // Pruned against Homey's own device list, so a device PELS cannot read or
  // control for a while keeps what was learned about it.
  ctx.deviceReads.pruneToHomeyDevices((homeyDeviceIds) => {
    pruneMissingLearnedPowerPeaks(ctx, homeyDeviceIds);
    ctx.deviceControlSettings.pruneSetupForMissingDevices(homeyDeviceIds);
    ctx.deviceManager?.evCarOfferLimits.prune(homeyDeviceIds);
    options.pruneCommandability(homeyDeviceIds);
    // Once per boot, on the first accepted device read (`typedPowerFigureConversion.ts`).
    ctx.flowBacked.convertTypedPowerFigures();
  });
  return snapshot;
};

/**
 * This home's plan input: the snapshot pre-pass, the membership complement, the
 * charging-installation fold (`foldChargingInstallations`), and
 * the shared planned-set filter.
 *
 * Membership complement: with sub-homes configured, a home plans only its own
 * members; a sub-home device is simply not in the main plan input (uncontrolled
 * — never double-controlled). Every configured meter is then removed because it
 * is a source, never a controllable load. With no sub-homes or an explicit Main
 * meter, the same array is returned.
 *
 * `isRuntimePlannedDevice` is the SAME predicate the create-smart-task candidate
 * list and create-time validation use, so a `managed: false` device can never be
 * offered or persisted but left unplanned. `isPlannableDevice` (`lib/plan`) says
 * which of those appear in the plan: a device with a power reading, a
 * temperature device, which without a reading gets its setpoints and no power
 * limiting, or a home battery with a storage cluster. An unmetered binary
 * device appears as Manual for setup guidance, with no executable commands.
 */
export const buildHomePlanDevices = (
  ctx: AppContext,
  homeId: HomeId,
  options: BuildHomePlanDevicesOptions,
): PlanInputDevice[] => {
  const source = createPlanInputProjectionSource(ctx);
  const snapshot = runSnapshotPrePass(ctx, options);
  const membership = ctx.homeMembership;
  let homeDevices = homeId === MAIN_HOME_ID ? snapshot : [];
  if (membership) homeDevices = membership.filterDevicesForHome(snapshot, homeId);
  const devices = foldChargingInstallations(homeDevices, source)
    .map((device) => projectPlanInputDevice(source, device, options))
    .filter((device) => isPlannableDevice(device) && isRuntimePlannedPlanDevice(device));
  // The mode catalog owner puts the home's planned set in order: unique,
  // gap-free, no ties (`packages/shared-domain/src/settings/modePriorities.ts`).
  const deviceIds = devices.map((device) => device.id);
  const lastResortIds = new Set(devices.filter((device) => device.lastResort).map(({ id }) => id));
  const priorities = options.getPrioritiesForDevices(deviceIds, (id) => lastResortIds.has(id));
  return devices.map((device) => ({ ...device, priority: priorities.getPriority(device.id) }));
};
