import { refreshChargingSetupForControlSettings } from './deviceDetail/chargingCurrent.tsx';
import { notifyMonthlyCapacitySettingChanged } from './norwayMonthlyCapacityActions.ts';
import {
  clearEvCarCurrentLimits, loadEvCarCurrentLimits, clearEvChargerCurrentLimits, loadEvChargerCurrentLimits,
} from './deviceDetail/chargingCurrentLimits.tsx';
import { invalidateDeferredObjectiveHistoryRead } from './deferredObjectiveHistoryRead.ts';
import { notifySchedulesSettingChanged } from './schedules.ts';
import { notifyDeviceOverrideSettingChanged } from './deviceOverrideStore.ts';
import { syncSettingsHubChips } from './settingsHubChips.ts';
import { refreshAreaPowerReadingsBanner } from './powerReadingsBanner.ts';
import {
  SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH,
  SETTINGS_UI_DEVICES_PATH,
  SETTINGS_UI_PLAN_PATH,
  SETTINGS_UI_POWER_PATH,
  SETTINGS_UI_PRICES_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import {
  CAPACITY_ENABLED,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  MAIN_FUSE_AMPS,
  MAIN_FUSE_SUPPLY,
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_PERIOD_MINUTES,
  CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_TARIFF,
  CAPACITY_TARIFF_CATALOGUE_CACHE,
  HOMEY_ENERGY_METER_DEVICE_ID,
  POWER_SOURCE,
  BATTERY_CONTROL_DEVICES,
  BUDGET_EXEMPT_DEVICES,
  PER_DEVICE_OBJECTIVE_KEY_PREFIX,
  DEVICE_CONTROL_PROFILES,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_POWER_CONTROL_MODES,
  DEVICE_EXPECTED_POWER_OVERRIDES,
  DEVICE_DRIVER_OVERRIDES,
  EV_BOOST_SETTINGS,
  EV_CHARGING_SESSION_SMOOTHING,
  EV_CHARGE_TARGET_SETTINGS,
  EV_CAR_ASSOCIATIONS,
  EV_CAR_CURRENT_LIMITS,
  EV_CHARGER_CURRENT_LIMITS,
  NATIVE_EV_WIRING_DEVICES,
  RESPECT_EXTERNAL_OFF_DEVICES,
  DEVICE_PHASE_CONNECTIONS,
  DEVICE_START_POLICIES,
  DEBUG_LOGGING_TOPICS,
  DEVICE_HOME_ASSIGNMENTS,
  CAPACITY_PRIORITIES,
  HOMES_CONFIG,
  HOMES_CONFIG_INITIALIZED,
  MAIN_HOME_ID,
  MODE_ALIASES,
  MODE_CATALOG_INITIALIZED,
  MODE_DEVICE_TARGETS,
  NORWAY_PRICE_MODEL,
  homeScopedSettingsKey,
  OPERATING_MODE_SETTING,
  OVERSHOOT_BEHAVIORS,
  TEMPERATURE_BOOST_SETTINGS,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
  TEMPERATURE_CONTROL_MODES,
  POWERHOUR_DEVICE_ID,
  PRICE_SCHEME,
  SWEDEN_PRICE_AREA, SWEDEN_PROVIDER_SURCHARGE, SWEDEN_TARIFF,
  WEATHER_ADVISOR_SETTINGS,
  PV_FORECAST_SOURCE,
  PLAN_STATUS_PUBLISHED_EVENT,
  POWER_TRACKER_PERSISTED_EVENT,
  PRICE_OPTIMIZATION_ENABLED,
  PRICE_OPTIMIZATION_SETTINGS,
  MANAGED_DEVICES,
  DEVICE_POWER_SOURCES,
  LAST_RESORT_DEVICES,
  DEVICE_BINARY_SWITCHES,
  CONTROLLABLE_DEVICES,
  DAILY_BUDGET_ENABLED,
  DAILY_BUDGET_PRICE_SHAPING_ENABLED,
  DAILY_DIAGNOSTICS_REPORT,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import { refreshCurrentModes } from './currentModes.ts';
import { loadSetupPrices } from './setupPricesLoad.ts';
import { loadAdvancedSettings, loadCapacitySettings, notifyAreaSimulationSettingChanged } from './capacity.ts';
import { DIAGNOSTICS_REPORT_SWITCHES, loadDiagnosticsReportSwitch } from './diagnosticsReportSwitches.ts';
import { notifyHomeLimitsSettingChanged, notifyHomeLimitsStatusPublished } from './homeLimits.ts';
import { getHomeScope, notifyHomeScopeSettingChanged } from './homeScope.ts';
import {
  invalidateApiCache,
  invalidateApiCacheForAllHomes,
  invalidateApiCacheForScopedHomes,
  invalidateSettingCache,
  primeApiCache,
} from './homey.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';
import { notifyInverterCurtailmentSettingChanged, reloadPriceConfigSettings } from './priceConfig.ts';
import { refreshBudgetAdjust } from './budgetAdjustController.ts';
import { refreshDailyBudgetPlan } from './dailyBudget.ts';
import {
  clearEvCarAssociations,
  loadDeviceExpectedPowerOverrides,
  loadEvBoostSettings,
  loadEvChargingSessionSmoothingSettings,
  loadEvChargeTargetSettings,
  loadEvCarAssociations,
  loadShedBehaviors,
  loadTemperatureBoostSettings,
} from './deviceDetail/index.ts';
import {
  clearRecommendationDismissals,
  loadRecommendationDismissals,
  refreshAfterSetupRecommendations,
  refreshDailyReportSuggestion,
  refreshHardCapRecommendation,
  refreshRecommendationSurfaces,
  SETUP_RECOMMENDATION_DISMISSALS,
} from './recommendations.ts';
import { loadDeviceControlProfiles } from './deviceControlProfiles.ts';
import { reloadSetupIntentIfChanged } from './setupIntent.ts';
import { reloadSetupMessageIfChanged } from './setupMessage.ts';
import { refreshDeadlinesHistory, refreshDeadlinesList } from './deadlinesList.ts';
import { loadDeferredObjectiveSettings } from './deferredObjectiveSettings.ts';
import { applyDeferredObjectiveActivePlansPush } from './deferredObjectiveActivePlans.ts';
import { handleWeatherAdvisorSettingsChanged } from './weatherInsight.ts';
import { DAILY_BUDGET_REFRESH_KEYS, DAILY_BUDGET_SETTINGS_KEYS } from './realtimeDailyBudgetKeys.ts';
import {
  isPanelVisible,
  refreshDailyBudgetIfVisible,
  refreshDevicesForUi,
  refreshHomeBadgesForUi,
  refreshModeAndDeviceControls,
  refreshOverviewPlanIfVisible,
  refreshPriceOptimizationSettings,
  refreshPlanForUi,
  refreshPlanHistoryIfVisible,
  refreshPowerDataIfVisible,
  refreshPricesIfVisible,
  refreshStaleDataStatus,
  runLoggedTask,
} from './uiRefreshTasks.ts';

/**
 * Routes a single changed settings key to the views that read it. Homey pushes
 * `settings.set` / `settings.unset` for every persisted write — including the
 * app's own — so this is the WebView's main freshness path: without a route
 * here the affected surface keeps showing its bootstrap value for the rest of
 * the session.
 *
 * Split out of `realtime.ts` (which keeps the `plan_updated` / `power_updated`
 * / `prices_updated` realtime handlers) so the key→view table can grow without
 * pushing that entry point over its line budget.
 */

const CAPACITY_SETTINGS_KEYS = new Set([
  CAPACITY_ENABLED,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  MAIN_FUSE_AMPS,
  MAIN_FUSE_SUPPLY,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_PERIOD_MINUTES,
  CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_TARIFF,
  CAPACITY_TARIFF_CATALOGUE_CACHE, PRICE_SCHEME, SWEDEN_TARIFF,
  CAPACITY_DRY_RUN,
  POWER_SOURCE,
  HOMEY_ENERGY_METER_DEVICE_ID,
  HOMES_CONFIG, HOMES_CONFIG_INITIALIZED,
]);

const refreshCapacitySettings = (key: string, context: 'settings.set' | 'settings.unset') => {
  if (!CAPACITY_SETTINGS_KEYS.has(key)) return;
  const powerLimitsChanged = [
    CAPACITY_ENABLED, GRID_IMPORT_ENABLED, GRID_IMPORT_LIMIT_KW, MAIN_FUSE_SUPPLY, MAIN_FUSE_AMPS,
    CAPACITY_TARIFF, CAPACITY_TARIFF_CATALOGUE_CACHE, PRICE_SCHEME, SWEDEN_TARIFF,
  ].includes(key);
  if (key === CAPACITY_LIMIT_KW || powerLimitsChanged) invalidateApiCacheForAllHomes(SETTINGS_UI_POWER_PATH);
  if (key === CAPACITY_ENABLED || key === CAPACITY_LIMIT_KW || key === CAPACITY_FOLLOW_MONTH_PEAK) {
    if (key === CAPACITY_FOLLOW_MONTH_PEAK) invalidateApiCacheForAllHomes(SETTINGS_UI_POWER_PATH);
    runLoggedTask(refreshHardCapRecommendation(), 'Failed to refresh hard cap advice', context);
  }
  if (powerLimitsChanged) {
    invalidateApiCacheForAllHomes(SETTINGS_UI_PLAN_PATH);
    refreshOverviewPlanIfVisible(context);
  }
  // The held hard cap moves with the switch: the running scalars and the hero's cap.
  if (key === CAPACITY_DRY_RUN || key === CAPACITY_FOLLOW_MONTH_PEAK) {
    invalidateApiCacheForAllHomes(SETTINGS_UI_PLAN_PATH);
    refreshOverviewPlanIfVisible(context);
  }
  runLoggedTask(loadCapacitySettings(), 'Failed to load capacity settings', context);
};

const ADVANCED_SETTINGS_KEYS = new Set([
  DEBUG_LOGGING_TOPICS,
  'debug_logging_enabled',
]);

const PRICE_REFRESH_KEYS = new Set([
  // The runtime's source re-selection changes the provenance carried on the
  // prices payload, so a source write must invalidate the cached read model.
  PV_FORECAST_SOURCE,
  // The runtime re-reads the peer app on this write, so the source account it
  // carries on the prices payload moves with it.
  POWERHOUR_DEVICE_ID,
  PRICE_OPTIMIZATION_ENABLED,
  PRICE_OPTIMIZATION_SETTINGS,
]);

const DEVICE_CONTROL_KEYS = new Set([
  MANAGED_DEVICES,
  DEVICE_POWER_SOURCES,
  LAST_RESORT_DEVICES,
  DEVICE_BINARY_SWITCHES,
  // A home battery's Managed toggle.
  BATTERY_CONTROL_DEVICES,
  CONTROLLABLE_DEVICES,
  BUDGET_EXEMPT_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  RESPECT_EXTERNAL_OFF_DEVICES,
  DEVICE_PHASE_CONNECTIONS,
  // Decides whether the device page offers Electrical connection.
  MAIN_FUSE_SUPPLY,
  DEVICE_START_POLICIES,
  DEVICE_DRIVER_OVERRIDES,
  DEVICE_CONTROL_PROFILES,
  DEVICE_TARGET_POWER_CONFIGS,
  // A Flow-set figure changes the device's resolved `expectedPowerKw`, which
  // the device page's Power section and the cards read.
  DEVICE_EXPECTED_POWER_OVERRIDES,
  TEMPERATURE_BOOST_SETTINGS,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
  TEMPERATURE_CONTROL_MODES,
]);
const PLAN_REFRESH_KEYS = new Set([
  CAPACITY_PRIORITIES,
  MODE_DEVICE_TARGETS,
  BUDGET_EXEMPT_DEVICES,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
  TEMPERATURE_CONTROL_MODES,
  OPERATING_MODE_SETTING,
]);
const MODE_CATALOG_KEYS = [
  OPERATING_MODE_SETTING,
  MODE_ALIASES,
  MODE_CATALOG_INITIALIZED,
  CAPACITY_PRIORITIES,
  MODE_DEVICE_TARGETS,
] as const;

const refreshModeCatalogSurfaces = (key: string, context: string): void => {
  const { selectedHomeId } = getHomeScope();
  if (!MODE_CATALOG_KEYS.some((baseKey) => (
    key === baseKey || key.startsWith(`${baseKey}:`)
  ))) return;
  runLoggedTask(refreshCurrentModes(), 'Failed to refresh current modes', context);
  if (!MODE_CATALOG_KEYS.some((baseKey) => (
    key === homeScopedSettingsKey(baseKey, selectedHomeId)
  ))) return;
  refreshModeAndDeviceControls();
};

// An area added/removed elsewhere rewrites `homes_config`: refresh the shell's
// scope roster first (it owns the selection), then let the open meter-area
// Limits card react to external status/scalar changes on the suffixed keys the
// CAPACITY_SETTINGS_KEYS set intentionally excludes. The aggregate posture
// behind the global simulation banner and the hub chip re-resolves on BOTH a
// suffixed `capacity_dry_run:<homeId>` write (the Limits control toggle, a
// second WebView — the exact-key sets can never match it) AND the roster keys
// themselves, which decide which flags belong in the posture at all.
const notifyHomeScopedControllers = (key: string) => {
  notifyHomeScopeSettingChanged(key);
  notifyHomeLimitsSettingChanged(key);
  notifyMonthlyCapacitySettingChanged(key);
  notifyAreaSimulationSettingChanged(key);
};

const refreshDailyBudgetSettings = (key: string) => {
  if (!DAILY_BUDGET_REFRESH_KEYS.has(key)) return;
  if (DAILY_BUDGET_SETTINGS_KEYS.has(key)) {
    runLoggedTask(refreshBudgetAdjust(), 'Failed to refresh adjust draft', 'settings.set');
  }
  runLoggedTask(refreshDailyBudgetPlan(), 'Failed to refresh daily budget', 'settings.set');
  // A budget that shapes toward cheaper hours uses prices: the setup path's
  // Prices step applies.
  if (key === DAILY_BUDGET_ENABLED || key === DAILY_BUDGET_PRICE_SHAPING_ENABLED) {
    runLoggedTask(loadSetupPrices(), 'Failed to refresh the setup path after a daily budget change', 'settings.set');
  }
  // The hub's Daily-budget `Off` chip tracks `daily_budget_enabled` — cheap
  // cached reads, so syncing on every budget-key change is fine.
  syncSettingsHubChips();
};

// The price source and the settings the runtime prices with. The prices read
// says which of them the owner chose, so a change to any of them reloads it.
const PRICE_SETUP_KEYS: ReadonlySet<string> = new Set([
  PRICE_SCHEME, SWEDEN_TARIFF, SWEDEN_PRICE_AREA, SWEDEN_PROVIDER_SURCHARGE,
  NORWAY_PRICE_MODEL,
  POWERHOUR_DEVICE_ID,
  'price_area',
  'provider_surcharge',
  'nettleie_fylke',
  'nettleie_orgnr',
  'nettleie_tariffgruppe',
]);

const refreshPriceSettings = (key: string, context: 'settings.set' | 'settings.unset') => {
  const setupChanged = PRICE_SETUP_KEYS.has(key);
  // Dropped first: every reload below reads it. The page shows the source the
  // runtime has in force and which settings the owner chose, which the prices
  // read carries; a cached read would show them from before this change.
  if (setupChanged || PRICE_REFRESH_KEYS.has(key)) {
    invalidateApiCache(SETTINGS_UI_PRICES_PATH);
    document.dispatchEvent(new Event('prices-updated'));
  }
  if (PRICE_REFRESH_KEYS.has(key)) refreshPricesIfVisible(context);
  if (key === PRICE_OPTIMIZATION_ENABLED || key === PRICE_OPTIMIZATION_SETTINGS || setupChanged) {
    runLoggedTask(
      refreshAfterSetupRecommendations(),
      'Failed to refresh setup suggestions after Price settings changed',
      context,
    );
  }
  if (!setupChanged) return;
  runLoggedTask(reloadPriceConfigSettings(), 'Failed to reload price settings', context);
  refreshPricesIfVisible(context);
};

/** The Main home's tracker persisted: the whole-home power read models are stale. */
const refreshMainPowerTracker = (context: string) => {
  invalidateApiCacheForAllHomes(SETTINGS_UI_POWER_PATH);
  // The whole-home `ui_devices` payload derives `hasExhibitedExport` from this
  // same tracker, so a tracker persist must sweep the devices entries too —
  // Main's mirror of the scoped rule below. Without it a single-home install
  // that cached `ui_devices` before its first material export keeps the
  // solar-surplus and export-price affordances hidden until the WebView
  // reloads, even though the export is recorded.
  invalidateApiCacheForAllHomes(SETTINGS_UI_DEVICES_PATH);
  // Visible surfaces only: the Usage tab refetches on activation, so a hidden
  // panel has nothing to repaint and the read would only cost the app.
  refreshPowerDataIfVisible(context, { force: true });
  refreshStaleDataStatus(context);
  refreshDailyBudgetIfVisible(context);
};

const refreshHomeScopedReadModels = (key: string, context: string) => {
  // The roster (`homes_config`) and the device→home pins
  // (`device_home_assignments`) decide which home ids resolve at all and which
  // devices a scoped read serves — neither writes any suffixed status key, so
  // without this branch a deleted area's cached payload would keep rendering
  // `homeScope: resolved` for a home the runtime no longer has, and a re-pinned
  // device would stay in the wrong home's list for the session. The bare
  // entries are untouched: the whole-home read models don't depend on either.
  if (key === HOMES_CONFIG || key === DEVICE_HOME_ASSIGNMENTS) {
    invalidateApiCacheForScopedHomes(SETTINGS_UI_PLAN_PATH);
    invalidateApiCacheForScopedHomes(SETTINGS_UI_POWER_PATH);
    invalidateApiCacheForScopedHomes(SETTINGS_UI_DEVICES_PATH);
    // Both writes affect Devices badges, set or cleared; the shared home-scope
    // refresh separately updates the ownership map the filtered Modes list uses.
    refreshHomeBadgesForUi(context);
    return;
  }
  if (!key.startsWith(`${CAPACITY_DRY_RUN}:`)) return;
  // Card statuses belong to the producer. Drop cached area plans even when
  // their area is hidden, then refetch the selected area's visible Overview.
  invalidateApiCacheForScopedHomes(SETTINGS_UI_PLAN_PATH);
  const { selectedHomeId } = getHomeScope();
  if (selectedHomeId !== MAIN_HOME_ID
    && key === homeScopedSettingsKey(CAPACITY_DRY_RUN, selectedHomeId)) {
    refreshOverviewPlanIfVisible(context);
  }
};

// A home commits a plan by publishing its status, and the runtime announces
// that through the `plan_status_published` push carrying the home id — the
// status lives in the app's memory, under no settings key, so there is no
// `settings.set` echo. Together with `power_tracker_persisted` it is the ONLY
// freshness signal a sub-home gets, because the realtime `plan_updated` /
// `power_updated` streams are the main home's and are deliberately never
// widened (widening them would repaint Main's Overview from a sub-home's
// device set in a Homey-cached stale WebView).
/** Main's status published: the whole-home power read models are stale, and the stale-data banner re-reads. */
const refreshMainPlanStatus = (context: string) => {
  invalidateApiCacheForAllHomes(SETTINGS_UI_POWER_PATH);
  refreshStaleDataStatus(context);
};

/**
 * An area's status published. Drop every home-scoped plan/power entry rather
 * than only that area's — the over-broad sweep costs at most one refetch per
 * area while being impossible to get wrong; the BARE entries are untouched,
 * because an area's publish says nothing about the whole home. The SELECTED
 * area's committed plan repaints a visible Overview from the scoped reads
 * just invalidated (Main's Overview mirror is the `plan_updated` push), and
 * an open Limits card for it re-reads its status.
 */
const refreshAreaPlanStatus = (homeId: string, context: string) => {
  invalidateApiCacheForScopedHomes(SETTINGS_UI_PLAN_PATH);
  invalidateApiCacheForScopedHomes(SETTINGS_UI_POWER_PATH);
  if (getHomeScope().selectedHomeId !== homeId) return;
  void refreshAreaPowerReadingsBanner();
  refreshOverviewPlanIfVisible(context);
  notifyHomeLimitsStatusPublished(homeId);
};

/** The runtime published a home's status (`plan_status_published`), routed by the home id it carries. */
export const handlePlanStatusPublished = (payload: unknown) => {
  const homeId = payload !== null && typeof payload === 'object'
    ? (payload as { homeId?: unknown }).homeId
    : undefined;
  if (typeof homeId !== 'string' || homeId.length === 0) return;
  if (homeId === MAIN_HOME_ID) refreshMainPlanStatus(PLAN_STATUS_PUBLISHED_EVENT);
  else refreshAreaPlanStatus(homeId, PLAN_STATUS_PUBLISHED_EVENT);
};

/** An area's tracker persisted: its scoped read models are stale, and a visible surface showing it repaints. */
const refreshAreaPowerTracker = (homeId: string, context: string) => {
  invalidateApiCacheForScopedHomes(SETTINGS_UI_PLAN_PATH);
  invalidateApiCacheForScopedHomes(SETTINGS_UI_POWER_PATH);
  // A scoped `ui_devices` payload derives `hasExhibitedExport` from that home's
  // power tracker, so a tracker persist must sweep the scoped devices entries
  // too — otherwise a meter-only PV area cached before its first export keeps
  // the solar-surplus controls hidden until the WebView reloads.
  invalidateApiCacheForScopedHomes(SETTINGS_UI_DEVICES_PATH);
  // The SELECTED area's own tracker persist repaints a visible Usage panel AND
  // a visible Overview — this push is that home's only power freshness signal
  // (the realtime `power_updated` push is Main's and is never widened), and
  // BOTH surfaces consume the scoped power payload just invalidated above: the
  // Overview hero's power, solar and freshness state come from it. Routing
  // only Usage left an open Overview cached until some later status write,
  // and the tracker persists on its own — scheduled persistence, the hourly
  // prune, a meter-swap freshness reset — with no status write beside it.
  if (getHomeScope().selectedHomeId !== homeId) return;
  void refreshAreaPowerReadingsBanner();
  refreshPowerDataIfVisible(context, { force: true });
  refreshOverviewPlanIfVisible(context);
};

// A per-device objective change (`deferred_objective.<id>`) changes the roster
// the runtime assembles from those keys (primed by the bootstrap). The exact
// changed key is invalidated by the caller, but the roster read model must be
// dropped + reloaded too, or the deadline list + PlanDeviceCards chips keep
// showing the pre-change state for the rest of the WebView session. Fires for
// BOTH `settings.set` (create/change) and `settings.unset` (clear).
const reloadObjectiveRoster = (context: string, roster?: unknown): void => {
  invalidateDeferredObjectiveHistoryRead();
  invalidateApiCache(SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH);
  if (isUnknownRecord(roster) && isUnknownRecord(roster.objectivesByDeviceId)) {
    primeApiCache(SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH, roster);
  }
  runLoggedTask(loadDeferredObjectiveSettings(), 'Failed to reload deferred objectives', context);
  // Each page refreshes on activation when hidden.
  if (isPanelVisible('#deadlines-panel')) {
    runLoggedTask(refreshDeadlinesList(), 'Failed to refresh deadlines list', context);
  }
  if (isPanelVisible('#deadlines-history-panel')) {
    runLoggedTask(refreshDeadlinesHistory(), 'Failed to load past tasks', context);
  }
};

const reloadObjectivesIfObjectiveKey = (key: string, context: string): void => {
  if (key.startsWith(PER_DEVICE_OBJECTIVE_KEY_PREFIX)) reloadObjectiveRoster(context);
};

export const handleDeferredObjectiveRosterUpdated = (roster?: unknown): void => (
  reloadObjectiveRoster('smartTaskRosterUpdated', roster)
);

/**
 * The runtime saved the smart-task active plans
 * (`deferred_objective_active_plans_updated`). They live in the userdata
 * store — no settings key, no `settings.set` echo — so the push carries the
 * resolved view, applied to `state.deferredObjectiveActivePlans` directly.
 * Without it the Overview device cards' EV state line (`EvDeadlineStateLine`)
 * shows the pre-revision schedule until the user reloads the WebView. A save
 * that dropped a plan (the task ended) arrives the same way.
 */
export const handleDeferredObjectiveActivePlansUpdated = (payload: unknown): void => {
  invalidateDeferredObjectiveHistoryRead();
  applyDeferredObjectiveActivePlansPush(payload);
  // A run that ended can extend or break a miss streak on the Overview row.
  refreshPlanHistoryIfVisible();
};

// A flag flip / device change must reach an already-open WebView: reload the
// weather settings snapshot and (when enabled) refetch the readout so the
// Budget card and Settings pickers track the new state without a reload.
// Fires for BOTH settings.set and settings.unset (clearing the blob disables).
// The sub-page stays open when the feature is toggled off — its master switch
// lives there, so the user must remain on the page to turn it back on.
const reloadWeatherInsightIfWeatherKey = (key: string, context: string): void => {
  if (key !== WEATHER_ADVISOR_SETTINGS) return;
  runLoggedTask(
    handleWeatherAdvisorSettingsChanged(),
    'Failed to reload weather insight',
    context,
  );
};

const reloadRecommendationsIfKey = (key: string, context: string): void => {
  if (key === SETUP_RECOMMENDATION_DISMISSALS) {
    if (context === 'settings.unset') {
      clearRecommendationDismissals();
      return;
    }
    runLoggedTask(loadRecommendationDismissals(), 'Failed to reload recommendation acknowledgements', context);
    return;
  }
  if (key === EV_CAR_ASSOCIATIONS) {
    if (context === 'settings.unset') {
      clearEvCarAssociations();
      refreshRecommendationSurfaces();
      return;
    }
    runLoggedTask(
      loadEvCarAssociations().then(refreshRecommendationSurfaces),
      'Failed to reload car associations for recommendations',
      context,
    );
  }
  // Turning the daily report on retires the suggestion to send one; clearing it
  // brings the suggestion back. Only that fact is re-read, so a slow price read
  // never holds the card.
  if (key === DAILY_DIAGNOSTICS_REPORT) {
    runLoggedTask(refreshDailyReportSuggestion(), 'Failed to refresh the daily report suggestion', context);
  }
};

/**
 * A device-control map changed: repaint what reads the maps. A battery's
 * takeover notice rides the device payload instead, and the runtime clears it
 * when Managed is turned back on, so that change fetches the list again.
 */
const refreshDeviceControlSurfaces = (key: string): void => {
  if (key === DEVICE_START_POLICIES || key === CONTROLLABLE_DEVICES || key === MANAGED_DEVICES) {
    refreshChargingSetupForControlSettings();
  }
  if (!DEVICE_CONTROL_KEYS.has(key)) return;
  refreshModeAndDeviceControls();
  if (key === BATTERY_CONTROL_DEVICES) refreshDevicesForUi();
};

export const createSettingsUnsetHandler = () => (key: string) => {
  // Clears `unset` the per-device key; reload objectives so a cleared task drops out
  // of an already-open WebView (Homey may deliver clears as an unset event).
  invalidateSettingCache(key);
  reloadSetupIntentIfChanged(key);
  reloadSetupMessageIfChanged(key);
  notifyInverterCurtailmentSettingChanged(key);
  notifySchedulesSettingChanged(key);
  // Main capacity settings retain the runtime's last-good values when absent.
  // Route the bare key through the full loader so it can preserve and repaint
  // that posture instead of fabricating a boot default.
  refreshCapacitySettings(key, 'settings.unset');
  notifyMonthlyCapacitySettingChanged(key);
  // An unset suffixed flag is a real posture change too: the runtime reads an
  // absent per-area flag as its simulating boot default. So is an unset
  // roster — the posture must narrow with it, and no other unset route
  // re-resolves it.
  notifyAreaSimulationSettingChanged(key);
  reloadObjectivesIfObjectiveKey(key, 'settings.unset');
  reloadWeatherInsightIfWeatherKey(key, 'settings.unset');
  reloadRecommendationsIfKey(key, 'settings.unset');
  if (key === EV_CAR_CURRENT_LIMITS || key === EV_CHARGER_CURRENT_LIMITS) {
    if (key === EV_CAR_CURRENT_LIMITS) clearEvCarCurrentLimits();
    else clearEvChargerCurrentLimits();
    refreshModeAndDeviceControls();
  }
  refreshModeCatalogSurfaces(key, 'settings.unset');
  // An unset device-control map is a real configuration change — the runtime
  // reads an absent map as "nobody opted in" — so it has to reload here too.
  // Only `settings.set` consulted this set before, leaving switches asserting a
  // configuration the runtime had already dropped.
  refreshDeviceControlSurfaces(key);
  refreshPriceSettings(key, 'settings.unset');
  // The home-scoped read-model routes fire on unset too — the full mirror of
  // the set path, because NONE of the keys that route reads is set-only: an
  // unset `capacity_dry_run:<selectedId>` returns the runtime posture to its
  // simulating boot default (an open area Overview must repaint, not keep the
  // live-control voice), and an unset roster/pins blob de-resolves the scoped
  // homes just like a rewrite does.
  refreshHomeScopedReadModels(key, 'settings.unset');
};

/**
 * The runtime persisted a home's tracker (`power_tracker_persisted`). The
 * tracker lives in the userdata store — no settings key, no `settings.set`
 * echo — so the push carries the home id and is routed by it: Main's
 * whole-home power refresh, or the area's scoped read-model sweep.
 */
export const handlePowerTrackerPersisted = (payload: unknown) => {
  const homeId = payload !== null && typeof payload === 'object'
    ? (payload as { homeId?: unknown }).homeId
    : undefined;
  if (typeof homeId !== 'string' || homeId.length === 0) return;
  if (homeId === MAIN_HOME_ID) refreshMainPowerTracker(POWER_TRACKER_PERSISTED_EVENT);
  else refreshAreaPowerTracker(homeId, POWER_TRACKER_PERSISTED_EVENT);
};

// Per-device setting maps the device page keeps a copy of: a write from
// anywhere reloads that copy.
const DEVICE_SETTING_RELOADERS: Readonly<Record<string, { load: () => Promise<void>; failure: string }>> = {
  // A saved limited temperature settles the suggestion to set one.
  [OVERSHOOT_BEHAVIORS]: {
    load: () => loadShedBehaviors().then(refreshRecommendationSurfaces),
    failure: 'Failed to load shed behaviors',
  },
  [TEMPERATURE_BOOST_SETTINGS]: {
    load: loadTemperatureBoostSettings,
    failure: 'Failed to load temperature boost settings',
  },
  [EV_BOOST_SETTINGS]: { load: loadEvBoostSettings, failure: 'Failed to load EV boost settings' },
  [EV_CHARGING_SESSION_SMOOTHING]: {
    load: () => loadEvChargingSessionSmoothingSettings().then(refreshModeAndDeviceControls),
    failure: 'Failed to load charging session settings',
  },
  [EV_CHARGE_TARGET_SETTINGS]: { load: loadEvChargeTargetSettings, failure: 'Failed to load charge target settings' },
  [EV_CAR_CURRENT_LIMITS]: {
    load: () => loadEvCarCurrentLimits().then(refreshModeAndDeviceControls),
    failure: 'Failed to load car charging current limits',
  },
  [EV_CHARGER_CURRENT_LIMITS]: {
    load: () => loadEvChargerCurrentLimits().then(refreshModeAndDeviceControls),
    failure: 'Failed to load charger default current limits',
  },
  [DEVICE_EXPECTED_POWER_OVERRIDES]: {
    load: loadDeviceExpectedPowerOverrides,
    failure: 'Failed to load expected power overrides',
  },
  // Steps change how a device is limited, and so which suggestions apply to it.
  [DEVICE_CONTROL_PROFILES]: {
    load: () => loadDeviceControlProfiles().then(refreshRecommendationSurfaces),
    failure: 'Failed to load device control profiles',
  },
  [DEVICE_TARGET_POWER_CONFIGS]: {
    load: loadDeviceControlProfiles,
    failure: 'Failed to load device control profiles',
  },
  [DEVICE_POWER_CONTROL_MODES]: {
    load: () => loadDeviceControlProfiles().then(refreshRecommendationSurfaces),
    failure: 'Failed to load device control choices',
  },
};

const reloadDeviceSettingIfKey = (key: string): void => {
  const reloader = DEVICE_SETTING_RELOADERS[key];
  if (reloader) runLoggedTask(reloader.load(), reloader.failure, 'settings.set');
};

export const createSettingsSetHandler = () => (key: string) => {
  invalidateSettingCache(key);
  reloadSetupIntentIfChanged(key);
  reloadSetupMessageIfChanged(key);
  notifyInverterCurtailmentSettingChanged(key);
  notifySchedulesSettingChanged(key);
  notifyDeviceOverrideSettingChanged(key);

  reloadObjectivesIfObjectiveKey(key, 'settings.set');
  reloadWeatherInsightIfWeatherKey(key, 'settings.set');
  reloadRecommendationsIfKey(key, 'settings.set');

  refreshCapacitySettings(key, 'settings.set');
  notifyHomeScopedControllers(key);
  if (ADVANCED_SETTINGS_KEYS.has(key)) {
    runLoggedTask(loadAdvancedSettings(), 'Failed to load advanced settings', 'settings.set');
  }
  const reportSwitch = DIAGNOSTICS_REPORT_SWITCHES.find((entry) => entry.settingKey === key);
  if (reportSwitch) {
    runLoggedTask(loadDiagnosticsReportSwitch(reportSwitch), `Failed to load the ${key} setting`, 'settings.set');
  }
  refreshModeCatalogSurfaces(key, 'settings.set');
  if (PLAN_REFRESH_KEYS.has(key) || DEVICE_CONTROL_KEYS.has(key)) {
    refreshPlanForUi('settings.set');
  }
  if (key === PRICE_OPTIMIZATION_SETTINGS) refreshPriceOptimizationSettings();
  reloadDeviceSettingIfKey(key);
  refreshDeviceControlSurfaces(key);

  refreshPriceSettings(key, 'settings.set');
  refreshHomeScopedReadModels(key, 'settings.set');
  refreshDailyBudgetSettings(key);
};
