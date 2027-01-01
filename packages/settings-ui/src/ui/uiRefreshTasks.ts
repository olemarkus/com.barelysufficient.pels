import { captureMonthlyCapacityRead, updateMonthlyCapacityUsage } from './norwayMonthlyCapacityActions.ts';
import {
  SETTINGS_UI_DEVICES_PATH,
  SETTINGS_UI_DEVICE_DIAGNOSTICS_PATH,
  SETTINGS_UI_PLAN_PATH,
  SETTINGS_UI_POWER_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import { getTargetDevices, renderDevices } from './devices.ts';
import { loadStaleDataStatus } from './capacity.ts';
import { refreshHomeBadges } from './homeBadges.ts';
import {
  getHomeScope, loadHomeScopeAtStartup, refreshHomeScope, refreshHomeScopeAndNotify, subscribeToHomeScope,
} from './homeScope.ts';
import { drawHiddenPage } from './hiddenPageDraw.ts';
import { getApiReadModel, invalidateApiCache, invalidateApiCacheForAllHomes, sleep } from './homey.ts';
import { loadModeAndPriorities, renderPriorities } from './modes.ts';
import { refreshCurrentPriceView, refreshPriceConfigView, renderPriceConfigDevices } from './priceConfig.ts';
import { refreshDailyBudgetPlan } from './dailyBudget.ts';
import {
  refreshPlan,
  refreshPlanHistory,
  refreshPlanPower,
  resetPlanSurfaceForScopeChange,
  resetPlanSurfaceIfScopeChanged,
} from './plan.ts';
import {
  getPowerUsageFromRead,
  markUsagePanelPendingForScopeChange,
  renderPowerStatsFromRead,
  renderPowerUsage,
  showKeptUsage,
} from './power.ts';
import { ReadRetry } from './readRetry.ts';
import { isUsagePowerCached, readUsagePower } from './usagePowerRead.ts';
import { state } from './state.ts';
import { nextPaint } from './utils.ts';
import { notifySetupPathChange } from './setupPathFacts.ts';
import { refreshPlanSurface } from './planSurfaceRefresh.ts';
import { logSettingsError } from './logging.ts';
import { reloadPriceOptimizationSettings } from './priceConfigSettingsIo.ts';

/**
 * The refresh actions the settings-UI shell's three drivers — the realtime
 * event handlers, the tab-activation hooks, and the `settings.set` router —
 * all invoke. They live here rather than in `realtime.ts` so those three
 * modules can be separate without importing each other in a cycle.
 *
 * Panel-visibility gating stays with the action (not the caller): a refresh
 * that paints a hidden panel is pure cost, and the tab-activation path fetches
 * on open anyway.
 */

const POWER_USAGE_REALTIME_REFRESH_MIN_INTERVAL_MS = 30 * 1000;

let lastPowerUsageRefreshStartedAt = 0;

// Monotonic run id for the Usage repaint. Its callers overlap freely — a rapid
// Main→area scope pick starts a second run while the first is still awaiting,
// and the older run's late completion would repaint over the newer one's.
// Each run stamps itself and every paint is gated on still being the latest
// run — the `rosterGeneration` precedent in `homeScope.ts`.
let powerRefreshGeneration = 0;

// The home whose complete figures are drawn on the Usage panel. A re-read for
// that home that gets no answer leaves them up; any other home gets the notice.
let drawnUsageHomeId: string | null = null;
let usageDrawStarted = false;
let usagePreparation: Promise<void> | null = null;
const usageReadRetry = new ReadRetry();

/** Run a fire-and-forget task, routing any rejection to the app log. */
export const runLoggedTask = (task: Promise<unknown>, message: string, context: string) => {
  task.catch((error) => {
    void logSettingsError(message, error, context);
  });
};

export const isPanelVisible = (selector: string): boolean => {
  const panel = document.querySelector(selector);
  return Boolean(panel && !panel.classList.contains('hidden'));
};

// The plan and the smart-task history reach an open Overview through their own
// pushes and settings events; a re-read every few status polls only heals one
// the WebView missed (a dropped realtime socket). The polls in between feed the
// hero's power from the status read they already make.
const OVERVIEW_SAFETY_NET_POLLS = 4;
let pollsSinceOverviewRead = 0;

// Opening the Overview, or picking a home while it is open, reads the plan anew:
// a device can have become held back (or gained a smart task) while the panel
// was hidden, and the plan carries the rescue chip's gate. The smart-task
// history its row's miss streaks come from is read alongside.
export const refreshOverviewPlan = (): Promise<void> => {
  // A full read: the safety net counts from here.
  pollsSinceOverviewRead = 0;
  invalidateApiCacheForAllHomes(SETTINGS_UI_PLAN_PATH);
  refreshPlanHistory();
  return refreshPlan();
};

// The roster read startup begins with, until the first Overview has used it.
let startupHomeScope: Promise<boolean> | null = null;

/** Starts what the first Overview needs besides the bootstrap, so they are read side by side. */
export const startOverviewReads = (): void => {
  startupHomeScope = loadHomeScopeAtStartup();
  // `loadDevicesForOverview` joins this read, and reports it if it fails.
  getApiReadModel(SETTINGS_UI_DEVICES_PATH).catch(() => {});
};

/**
 * Opening the Overview settles the meter areas, and with them a persisted or
 * deleted area's pick, BEFORE it resolves which home's plan to read. A failed
 * roster read keeps the last-good scope.
 */
export const openOverview = async (): Promise<void> => {
  if (startupHomeScope !== null) {
    await startupHomeScope;
    startupHomeScope = null;
    resetPlanSurfaceIfScopeChanged();
    // The bootstrap brought a plan along. It is shown at once, then read anew.
    await refreshPlan();
  } else if (await refreshHomeScope()) {
    // The scope subscription below has reset and refreshed the page already.
    return;
  }
  // The scope may have moved while the Overview was hidden: the stale home's
  // figures go before the read for the new one.
  resetPlanSurfaceIfScopeChanged();
  await refreshOverviewPlan();
};

// A hidden Overview reads the plan again when it opens.
export const refreshPlanForUi = (context: string) => {
  invalidateApiCacheForAllHomes(SETTINGS_UI_PLAN_PATH);
  refreshOverviewPlanIfVisible(context);
};

export const refreshOverviewOnStatusPoll = (context: string) => {
  if (!isPanelVisible('#overview-panel')) return;
  pollsSinceOverviewRead += 1;
  if (pollsSinceOverviewRead < OVERVIEW_SAFETY_NET_POLLS) {
    runLoggedTask(refreshPlanPower(), 'Failed to refresh overview power', context);
    return;
  }
  runLoggedTask(refreshOverviewPlan(), 'Failed to refresh plan', context);
};

export const refreshPlanHistoryIfVisible = () => {
  if (isPanelVisible('#overview-panel')) refreshPlanHistory();
};

// A selected meter area's own freshness path (multi-home): its
// `plan_status_published` push and its suffixed `capacity_dry_run:<id>` write
// repaint an OPEN Overview from the area's scoped reads (the caller already
// invalidated the scoped cache entries). Visible-only: the push fires on every
// area plan commit, and repainting a hidden panel is pure cost — the Overview
// activation hook refetches on open anyway.
export const refreshOverviewPlanIfVisible = (context: string) => {
  if (!isPanelVisible('#overview-panel')) return;
  runLoggedTask(refreshPlan(), 'Failed to refresh plan', context);
};

export const refreshCurrentPriceIfVisible = () => {
  if (!isPanelVisible('#electricity-prices-panel')) return;
  runLoggedTask(refreshCurrentPriceView(), 'Failed to refresh current price', 'periodicRefresh');
};

export const refreshPricesIfVisible = (context: string) => {
  if (!isPanelVisible('#electricity-prices-panel') && !isPanelVisible('#price-aware-devices-panel')) return;
  runLoggedTask(refreshPriceConfigView(), 'Failed to refresh prices', context);
};

export const refreshDailyBudgetIfVisible = (context: string) => {
  if (!isPanelVisible('#budget-panel')) return;
  runLoggedTask(refreshDailyBudgetPlan(), 'Failed to refresh daily budget', context);
};

export const refreshStaleDataStatus = (context: string) => {
  runLoggedTask(loadStaleDataStatus(), 'Failed to refresh stale data status', context);
};

export const refreshPowerData = async () => {
  lastPowerUsageRefreshStartedAt = Date.now();
  powerRefreshGeneration += 1;
  const generation = powerRefreshGeneration;
  // One discriminated read owns the complete Usage refresh. In particular, an
  // unavailable Main read must not be flattened to an empty hourly list and
  // then masked by a second successful stats read.
  const monthlyReadStamp = captureMonthlyCapacityRead();
  const { selectedHomeId } = getHomeScope();
  // A pick made while the page is hidden starts no run of its own: the home
  // check keeps this one from revealing the previous home's figures.
  const isCurrentRun = () => generation === powerRefreshGeneration
    && getHomeScope().selectedHomeId === selectedHomeId;
  usageReadRetry.cancel();
  const read = await readUsagePower();
  // A newer run started while this read was in flight; its answer owns the
  // panel. Dropping the whole completion keeps every Usage surface on the
  // same selected-home generation.
  if (!isCurrentRun()) return;
  if (read.state === 'failed') {
    usageReadRetry.afterFailure(() => refreshPowerDataIfVisible('usageReadRetry', { force: true }));
    if (drawnUsageHomeId === selectedHomeId) {
      showKeptUsage();
      return;
    }
  } else {
    usageReadRetry.reset();
  }
  // Drawn one chart at a time, so a tap meanwhile is answered. Only while the
  // page holds no other home's figures, which the new home's would mix with.
  const inPieces = !usageDrawStarted || drawnUsageHomeId === selectedHomeId;
  if (read.state !== 'failed') drawnUsageHomeId = null;
  if (read.state === 'served') {
    usageDrawStarted = true;
    renderPowerUsage(getPowerUsageFromRead(read));
    if (inPieces) await sleep(0);
  }
  await renderPowerStatsFromRead(read, isCurrentRun, monthlyReadStamp, inPieces);
  if (read.state === 'served' && isCurrentRun()) drawnUsageHomeId = selectedHomeId;
};

/**
 * Startup leaves a hidden Usage page to `prepareUsage` and only hands
 * Limits & safety the month's peaks, which it shows as it opens.
 */
export const loadPowerDataAtStartup = async (): Promise<void> => {
  if (isPanelVisible('#usage-panel')) {
    await refreshPowerData();
    return;
  }
  const monthlyReadStamp = captureMonthlyCapacityRead();
  const read = await readUsagePower();
  if (read.state === 'served') updateMonthlyCapacityUsage(read.payload, monthlyReadStamp);
};

/** Draws a hidden Usage page from the figures already held, so it opens at once. */
export const prepareUsage = async (): Promise<void> => {
  const panel = document.getElementById('usage-panel');
  if (!panel || usageDrawStarted || isPanelVisible('#usage-panel') || !isUsagePowerCached()) return;
  usagePreparation = drawHiddenPage(panel, refreshPowerData);
  try {
    await usagePreparation;
  } finally {
    usagePreparation = null;
  }
};

/**
 * Opening Usage reads the meter areas and then the selected home's figures. A
 * page not yet drawn for that home first shows the ones already held.
 */
export const openUsage = async (): Promise<void> => {
  // A preparation under way finishes on the open page.
  await usagePreparation?.catch(() => undefined);
  if (drawnUsageHomeId !== getHomeScope().selectedHomeId && isUsagePowerCached()) {
    await nextPaint();
    await refreshPowerData();
  }
  invalidateApiCacheForAllHomes(SETTINGS_UI_POWER_PATH);
  // Areas first, so a persisted pick, or a deleted area's fall back to Main, is
  // settled before the read. A failed roster read keeps the last-good scope. A
  // published change has refreshed the page through its subscription.
  if (!await refreshHomeScope()) await refreshPowerData();
};

export const refreshPowerDataIfVisible = (
  context: string,
  options: { force?: boolean; invalidateBeforeRefresh?: boolean } = {},
) => {
  if (!isPanelVisible('#usage-panel')) return;
  const now = Date.now();
  if (!options.force && now - lastPowerUsageRefreshStartedAt < POWER_USAGE_REALTIME_REFRESH_MIN_INTERVAL_MS) {
    return;
  }
  if (options.invalidateBeforeRefresh) {
    invalidateApiCacheForAllHomes(SETTINGS_UI_POWER_PATH);
  }
  runLoggedTask(refreshPowerData(), 'Failed to refresh power data', context);
};

// Follow the shell's home scope on the Usage panel (registered at import time,
// the `homeLimits.ts` precedent): a pick from the global bar repaints the
// visible Usage surface from the newly selected home's own read, immediately —
// no throttle, since the user just asked for a different home. Off-panel picks
// skip the READ (the Usage activation hook re-reads the scope on the next
// open) but still invalidate what is on the panel — see below.
subscribeToHomeScope(() => {
  // Pending state FIRST, before the refresh is even started: the scope chip has
  // already flipped to the new home's name, and the panel below it still holds
  // the previous home's numbers. Hiding them until the new home's run owns a
  // complete paint is what keeps the name and the figures the same home's.
  markUsagePanelPendingForScopeChange();
  if (!isPanelVisible('#usage-panel')) return;
  runLoggedTask(refreshPowerData(), 'Failed to refresh power data', 'homeScope');
});

// The Overview's twin subscription. Blank to the skeleton FIRST: the previous
// home's hero and cards must never sit under the just-picked home's name while
// the scoped read is in flight — a wrong home's numbers labelled with the new
// one is worse than a moment of loading shimmer.
subscribeToHomeScope(() => {
  // The first Overview waits for the startup roster itself (`openOverview`).
  if (startupHomeScope !== null || !isPanelVisible('#overview-panel')) return;
  resetPlanSurfaceForScopeChange();
  runLoggedTask(refreshOverviewPlan(), 'Failed to refresh plan', 'homeScope');
});

subscribeToHomeScope(() => {
  if (!isPanelVisible('#modes-panel')) return;
  runLoggedTask(loadModeAndPriorities().then(() => {
    if (state.devicesLoaded) renderPriorities(state.latestDevices);
  }), 'Failed to load modes for the selected home', 'homeScope');
});

const renderLatestDevices = (devices: Awaited<ReturnType<typeof getTargetDevices>>) => {
  state.latestDevices = devices;
  renderPriorities(devices);
  renderDevices(devices);
  renderPriceConfigDevices();
  // The Overview's cards are DEVICE rows, so a new device list is a reason to
  // repaint it — the plan alone no longer determines what it shows. Without
  // this, a device list that arrives after the plan leaves the Overview blank
  // until the next plan or power event, which on a flow-powered install can be
  // an unbounded wait.
  refreshOverviewPlanIfVisible('devicesUpdated');
  document.dispatchEvent(new CustomEvent('devices-updated', { detail: { devices } }));
};

const publishDeviceLoadFailure = (): void => {
  if (state.devicesLoaded) return;
  state.devicesReadState = 'unavailable';
  // A malformed response may have reached the transport cache before the
  // device adapter rejected it. A later page activation must read again.
  invalidateApiCache(SETTINGS_UI_DEVICES_PATH);
  notifySetupPathChange();
  refreshPlanSurface();
};

/**
 * Loads the device payload for the OVERVIEW without repainting anything else.
 *
 * The Overview needs `state.latestDevices` because its cards are device rows
 * now, but it does not need the Devices list, the priority rows, or the
 * price-optimization list painted — those panels are hidden, and painting them
 * from here made their DOM appear at boot, before the settings those rows read
 * had loaded. Each device panel still paints on its own activation
 * (`ensureDevicePanelsPainted`), which is where it always did.
 */
export const loadDevicesForOverview = () => {
  if (state.devicesLoaded || state.devicesLoading) return;
  state.devicesLoading = true;
  state.devicesReadState = 'loading';
  getTargetDevices()
    .then((devices) => {
      state.devicesLoaded = true;
      state.latestDevices = devices;
      document.dispatchEvent(new CustomEvent('devices-updated', { detail: { devices } }));
      // The plan has its own reads, which a further one here would overtake.
      refreshPlanSurface();
    })
    .catch((error) => {
      publishDeviceLoadFailure();
      void logSettingsError('Failed to load devices', error, 'loadDevicesForOverview');
    })
    .finally(() => {
      state.devicesLoading = false;
    });
};

/**
 * A device panel is opening and the payload is already in the store — repaint
 * from it. Needed because the Overview may have loaded the devices first, and
 * `loadDevicesOnce` short-circuits once they are loaded, which would otherwise
 * leave the opening panel empty.
 */
export const ensureDevicePanelsPainted = () => {
  if (!state.devicesLoaded) return;
  renderLatestDevices(state.latestDevices);
};

export const loadDevicesOnce = () => {
  state.devicesLoading = true;
  if (!state.devicesLoaded) {
    state.devicesReadState = 'loading';
    notifySetupPathChange();
  }
  getTargetDevices()
    .then((devices) => {
      state.devicesLoaded = true;
      renderLatestDevices(devices);
      // This load dispatches no `devices-updated`, which is what the setup path
      // listens for; the device list it just committed is one of its facts.
      notifySetupPathChange();
    })
    .catch((error) => {
      publishDeviceLoadFailure();
      void logSettingsError('Failed to load devices', error, 'loadDevicesOnce');
    })
    .finally(() => {
      state.devicesLoading = false;
    });
};

export const refreshDevicesForUi = () => {
  invalidateApiCacheForAllHomes(SETTINGS_UI_DEVICES_PATH);
  invalidateApiCache(SETTINGS_UI_DEVICE_DIAGNOSTICS_PATH);
  if (!state.devicesLoaded || state.devicesLoading) return;
  getTargetDevices()
    .then((devices) => renderLatestDevices(devices))
    .catch((error) => {
      void logSettingsError('Failed to refresh devices', error, 'settings.set');
    });
};

/**
 * Meter areas changed (`homes_config`): refetch the home-badge membership and
 * repaint the two lists that carry badges. The device payload itself is
 * unaffected, so this deliberately does NOT refetch `/ui_devices` — without it
 * the badges would keep naming the pre-edit areas for the rest of the session
 * (`loadDevicesOnce` only ever runs once).
 */
export const refreshHomeBadgesForUi = (context: string) => {
  runLoggedTask(Promise.all([refreshHomeScopeAndNotify(), refreshHomeBadges()]).then(() => {
    if (!state.devicesLoaded) return;
    renderLatestDevices(state.latestDevices);
  }), 'Failed to refresh meter area badges', context);
};

/** A write to `price_optimization_settings`: re-read it and repaint what shows it, an open device page included. */
export const refreshPriceOptimizationSettings = () => {
  reloadPriceOptimizationSettings()
    .then((changed) => {
      if (changed && state.devicesLoaded) renderLatestDevices(state.latestDevices);
    })
    .catch((error) => {
      void logSettingsError('Failed to reload price settings', error, 'settings.set');
    });
};

export const refreshModeAndDeviceControls = () => {
  loadModeAndPriorities()
    .then(() => {
      if (!state.devicesLoaded) return;
      // The canonical "devices changed, refresh every surface" pass, rather than
      // the subset this used to hand-roll. It also emits `devices-updated`, which
      // is what refreshes an OPEN detail panel — re-rendering the list does not
      // touch it, so a change made in another WebView (or via the Homey API)
      // otherwise left the panel's switches asserting the old configuration for
      // the rest of the session.
      renderLatestDevices(state.latestDevices);
    })
    .catch((error) => {
      void logSettingsError('Failed to load device control settings', error, 'settings.set');
    });
};
