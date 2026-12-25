/**
 * The wiring side of the per-home runtime registry (multi-home R7b). The
 * registry — its bundle map, recovery retry, stop latch, prepared ownership
 * samples and every transition over them — is
 * `lib/home/homeRuntimeRegistry.ts`. This file builds what lib/home may not
 * import: the power owner's source-epoch fence, and each area's capacity
 * bundle, composed from the plan, power and price factories against the power
 * source the registry names.
 */
import type { ControlContestRecording } from '../../lib/ports/controlContest';
import type { AppContext } from '../../lib/app/appContext';
import type { HomeModePriorityDevices } from '../../lib/home/homeModeCatalogTypes';
import type { HomesStore } from '../../lib/home/homeConfig';
import type { HomeMembershipService } from '../../lib/home/homeMembershipService';
import type { HomeModeCatalog } from '../../lib/home/homeModeCatalog';
import {
  HomeRuntimeRegistry as SubHomeRegistry,
  type SubHomeBundleFactory,
} from '../../lib/home/homeRuntimeRegistry';
import type { ModeOwnershipTransfer } from '../../lib/home/modeOwnershipTransfer';
import { SubHomeRuntime } from '../../lib/home/subHomeRuntime';
import type { MeterMonthlyPeaks } from '../../lib/power/meterMonthlyPeak';
import type { CapacityShortfallAlertListener } from '../../lib/power/capacityShortfallAlertDispatch';
import { PowerSourceEpochFence } from '../../lib/power/powerSourceEpochFence';
import { requireTrackerForMeter } from '../../lib/power/trackerMeterIdentity';
import type { PowerTrackerMeterIdentity } from '../../lib/power/trackerTypes';
import { requireHomeMembership } from '../appInit/contextGuards';
import { readConfiguredPowerSource } from '../powerSourceSettings';
import { createHomeCapacityBundle, type OwningHomeHooks } from './createHomeCapacityBundle';

/** The app's registry: lib/home's, with each area answering owning-home routing through its own plan. */
export type HomeRuntimeRegistry = SubHomeRegistry<OwningHomeHooks>;

/** Construct the registry over the app's ports; the caller runs its first reconcile. */
// eslint-disable-next-line max-params -- App-wide collaborators every home shares, not an argument bag.
export function createHomeRuntimeRegistry(
  ctx: AppContext & HomeModePriorityDevices,
  mainModeCatalog: HomeModeCatalog,
  /** The readiness signal handed to every bundle (execution gate). */
  membership: Pick<HomeMembershipService, 'isSubHomeExecutionReady'>,
  homesStore: HomesStore,
  modeOwnershipTransfer: ModeOwnershipTransfer,
  /** The app's record of drift corrections, which every area's plan engine feeds. */
  controlContests: ControlContestRecording,
  /** The month peaks the polled meters report; each area reads its own meter's. */
  meterMonthlyPeaks: MeterMonthlyPeaks,
  /** The app's Alerts list, which hears every area's immediate peak demand alert. */
  shortfallAlertTimeline: CapacityShortfallAlertListener,
): HomeRuntimeRegistry {
  const sourceEpoch = new PowerSourceEpochFence(() => readConfiguredPowerSource(ctx.homey.settings));
  const bundleFactory: SubHomeBundleFactory<OwningHomeHooks> = {
    create: (home, powerSource) => {
      const meterIdentity: PowerTrackerMeterIdentity = { powerSource, meterDeviceId: home.meterDeviceId };
      const initialPowerTrackerState = requireTrackerForMeter(ctx.getTrackerStore(), home.homeId, meterIdentity);
      return createHomeCapacityBundle(
        ctx,
        mainModeCatalog,
        new SubHomeRuntime(
          home,
          () => membership.isSubHomeExecutionReady(),
          () => sourceEpoch.isMeterSourceAuthorized(),
          () => sourceEpoch.isEpochDiscarded(),
        ),
        initialPowerTrackerState,
        meterIdentity,
        controlContests,
        meterMonthlyPeaks,
        shortfallAlertTimeline,
      );
    },
  };
  return new SubHomeRegistry(
    homesStore,
    modeOwnershipTransfer,
    {
      // The registry exists only while membership does (built after
      // `initHomeMembership`, dropped before `runUninit` clears it).
      getHomeIdForDevice: (deviceId) => requireHomeMembership(ctx).getHomeIdForDevice(deviceId),
    },
    bundleFactory,
    sourceEpoch,
    ctx.timers,
    () => ctx.getStructuredLogger('homes'),
  );
}
