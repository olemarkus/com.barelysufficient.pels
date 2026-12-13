import { CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { EV_SMART_TASK_SETTINGS } from '../../packages/shared-domain/src/settings/evSmartTaskSettings';
import type { HomeyRuntime } from '../ports/homeyRuntime';
import { CHARGING_PHASE_SETTINGS_KEY } from '../../packages/shared-domain/src/settings/chargingPhases';
import { DEVICE_OVERRIDE_PREFIX, isDeviceOverrideKey } from '../../packages/shared-domain/src/settings/deviceOverrides';
import {
  BATTERY_CONTROL_DEVICES,
  BUDGET_EXEMPT_DEVICES,
  RESPECT_EXTERNAL_OFF_DEVICES,
  DEVICE_PHASE_CONNECTIONS,
  DEVICE_START_POLICIES,
  CAPACITY_DRY_RUN,
  CAPACITY_ENABLED,
  GRID_IMPORT_ENABLED, GRID_IMPORT_LIMIT_KW,
  MAIN_FUSE_AMPS, MAIN_FUSE_SUPPLY,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_PERIOD_MINUTES,
  CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_TARIFF,
  CONTROLLABLE_DEVICES,
  DEVICE_CONTROL_PROFILES,
  DEVICE_POWER_SOURCES,
  LAST_RESORT_DEVICES,
  DEVICE_BINARY_SWITCHES,
  DEVICE_TEMPERATURE_SOURCES,
  DEVICE_DRIVER_OVERRIDES,
  DEVICE_EXPECTED_POWER_OVERRIDES,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_POWER_CONTROL_MODES,
  DEVICE_TARGET_POWER_REACHABILITY,
  DEBUG_LOGGING_TOPICS,
  DEVICE_HOME_ASSIGNMENTS,
  EV_BOOST_SETTINGS,
  EV_CHARGING_SESSION_SMOOTHING,
  EV_CHARGE_TARGET_SETTINGS,
  EV_CAR_ASSOCIATIONS,
  EV_CAR_CURRENT_LIMITS,
  EV_CHARGER_CURRENT_LIMITS,
  EXPORT_FIXED,
  EXPORT_PRICE_ENABLED,
  EXPORT_PRICE_SOURCE,
  EXPORT_SPOT_FACTOR,
  NORWAY_PRICE_MODEL,
  SWEDEN_TARIFF,
  SWEDEN_PRICE_AREA,
  SWEDEN_PROVIDER_SURCHARGE,
  HOMES_CONFIG,
  isHomeScopableBaseKey,
  MAIN_HOME_ID,
  MANAGED_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  OVERSHOOT_BEHAVIORS,
  TEMPERATURE_BOOST_SETTINGS,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
  TEMPERATURE_CONTROL_MODES,
  OPERATING_MODE_SETTING,
  HOMEY_ENERGY_METER_DEVICE_ID,
  parseHomeScopedSettingsKey,
  POWER_SOURCE,
  MAIN_POWER_CONTROL_MODE,
  PRICE_OPTIMIZATION_ENABLED,
  PRICE_OPTIMIZATION_SETTINGS,
  POWERHOUR_DEVICE_ID,
  PRICE_SCHEME,
  PV_FORECAST_SOURCE,
  WEATHER_ADVISOR_SETTINGS,
} from './settingsKeys';
import { recordSettingsRebuildRequest } from './settingsRebuildRequest';
import { getDebugEmitter, getLogger } from '../logging/logger';
import { normalizeError } from './errorUtils';
import type { DeviceOverridePlanInputs } from '../overrides/deviceOverrides';
import { createSettingsWriteDedupe } from './settingsWriteDedupe';
import { createDebouncedSyncScheduler } from './settingsHandlerDebounce';
import type { CapacitySettings } from '../../packages/contracts/src/capacitySettings';

const settingsLogger = getLogger('settings');
const emitSettingsDebug = getDebugEmitter('settings', 'settings');
export type PriceServiceLike = {
  refreshGridTariffData: (forceRefresh?: boolean) => Promise<void>;
  refreshSpotPrices: (forceRefresh?: boolean) => Promise<void>;
  updateCombinedPrices: () => void;
  loadPriceOptimizationSettings: () => void;
  updatePriceOptimizationEnabled: (logChange?: boolean) => void;
};

export type SettingsHandlerDeps = {
  homey: HomeyRuntime;
  loadCapacitySettings: () => void;
  syncGridTariffSelection: () => void;
  /**
   * Every Main-home settings write, by key, before the write dedupe and the
   * key's handler: the capacity owner opens a fresh retry window for a carried
   * key (`CapacitySettingsReloader.noteWritten`), so the handler's own reload,
   * and a correction whose first read misses, are asked again. Ignores every
   * other key.
   */
  noteCapacitySettingWritten: (key: string) => void;
  /**
   * The write dedupe skipped this Main-home key's handler: its value was
   * already processed, so no reload follows. The capacity owner re-reads a
   * carried key that is not reading back well-formed
   * (`CapacitySettingsReloader.recoverAfterSkippedWrite`).
   */
  recoverCapacitySettingsAfterSkippedWrite: (key: string) => void;
  deviceOverridePlanInputs: DeviceOverridePlanInputs;
  /**
   * Names the SETTINGS SOURCE that moved, not a rebuild trigger. The wiring that
   * supplies this (`setup/appInit/registerSettingsHandler.ts`) is what turns it into the
   * `settings` trigger — this module keeps its own vocabulary and stays off the
   * planner's.
   */
  rebuildPlanFromCache: (settingsSource: string, scope?: 'price_only') => Promise<void>;
  refreshTargetDevicesSnapshot: () => Promise<void>;
  getCapacitySettings: () => CapacitySettings;
  dailyBudget: BudgetSettingsReactions;
  priceService: PriceServiceLike;
  updateOverheadToken: (value?: number) => Promise<void>;
  updateDebugLoggingEnabled: (logChange?: boolean) => void;
  restartHomeyEnergyPoll: () => void;
  /** Synchronous meter-event edge: invalidate the old poll and meter sample now. */
  onHomeyEnergyMeterObserved: () => void;
  /** A `pv_forecast_source` write was observed — kick the Homey solar-forecast
   *  probe so a flip to `homey_energy`/`auto` does not wait out the 3 h tick.
   *  Required: the write has exactly one meaning, and an absent hook would be a
   *  wiring that forgot to answer, not a home with no answer to give. */
  onPvForecastSourceObserved: () => void;
  /** Schedule bounded Main authority repair after an explicit-meter event. */
  onMainMeterSelectionObserved: () => void;
  /**
   * Synchronously close the shared ownership generation before a homes/pins
   * event waits behind the serialized settings queue.
   */
  onHomeOwnershipConfigurationObserved: () => void;
  reloadWeatherAdvisor: () => void;
  /**
   * Re-read the "Leave off until turned on again" opt-in and release any hold
   * whose device is no longer opted in.
   */
  releaseDeOptedExternalOffHolds: () => void;
  /**
   * Adopt the persisted manual expected-power figures into the live map the
   * runtime resolves against. The map is otherwise loaded only at boot, so a
   * settings-UI write to `DEVICE_EXPECTED_POWER_OVERRIDES` needs this to take
   * effect without a restart.
   */
  reloadExpectedPowerOverrides: () => void;
  /**
   * Hand the owner's `battery_control_devices` change (a battery's Managed
   * toggle) to the battery control owner, which hands back every claimed
   * battery the owner just turned off.
   */
  applyBatteryControlSettings: () => void;
  /**
   * Synchronously observe a source settings event before it enters the async
   * settings queue. This closes per-home authorization for the new generation.
   */
  onHomeRuntimePowerSourceObserved: () => void;
  /**
   * Durably reset and replace per-home meter runtimes for the latest observed
   * source generation. Runs before the Homey Energy poll is restarted.
   */
  onHomeRuntimePowerSourceChanged: () => void;
  /** Synchronously publish the latest validated temperature-command policy before queueing. */
  onTemperatureControlPolicyObserved: () => void;
  /**
   * Writes to home-suffixed keys (`<base>:<homeId>`, non-main home, see
   * `parseHomeScopedSettingsKey`) route here instead of the exact-key
   * handlers — a `capacity_limit_kw:<homeId>` write must never reload the
   * main home's capacity scalars. The multi-home runtime registry is the
   * consumer; before it exists the write is ignored and absorbed by its
   * boot-time reconcile.
   * Rejections and throws are contained and logged; they never propagate to
   * the settings `set` listener.
   *
   * Consumer contract: invocations are NOT serialized against the settings
   * handler queue or against homes-config processing, and are NOT deduped —
   * expect echoes of the app's own suffixed writes. Treat every call as an idempotent
   * dirty-mark to reconcile against the homes registry, never as an ordered,
   * deduplicated command. An unknown homeId is transient: dirty-mark and
   * reconcile — never a destructive reset, never a dropped write.
   */
  onHomeScopedSettingChanged: (baseKey: string, homeId: string) => void | Promise<void>;
  /**
   * Recompute the cached device→home membership after a `homes_config` /
   * `device_home_assignments` write (both UNSUFFIXED global keys — ordinary
   * exact-key serialized dispatch, unlike the suffixed hook above). Read-only:
   * before membership is wired the write still persists, and membership
   * recomputes on the next snapshot refresh.
   */
  recomputeHomeMembership: () => void;
  /**
   * Reconcile the per-home capacity bundles after a `homes_config` write
   * (create new sub-home runtimes, tear down removed ones). Runs AFTER
   * `recomputeHomeMembership` so a freshly created bundle's first plan input
   * reads the recomputed membership.
   */
  reconcileHomeRuntimes: () => void;
  /** Rebuild pre-migration area followers after a Main catalog write. */
  rebuildHomeRuntimePlansForModeChange: () => void;
  /** Rebuild every live sub-home after a global per-device control policy changes. */
  rebuildAllHomeRuntimePlansForDeviceControlChange: () => void;
};

/** The daily-budget owner's settings reactions; dispatch does not choose its persistence policy. */
export type BudgetSettingsReactions = {
  readonly handlers: Record<string, () => Promise<void>>;
  refresh(): void;
  stop(): void;
};

export type SettingsHandler = ((key: string) => Promise<void>) & {
  stop: () => void;
};

const refreshPriceDerivedState = async (deps: SettingsHandlerDeps): Promise<void> => {
  deps.priceService.updateCombinedPrices();
  await handleDailyBudgetPriceChange(deps);
};

type SettingsHandlerMap = Record<string, () => Promise<void>>;
// A colon key whose base IS home-scopable but whose suffix the parser rejected
// (`capacity_limit_kw:`, `capacity_limit_kw:main`) dispatches as an ordinary
// exact key — almost certainly an emitter bug, so leave a debug trace first.
const logMalformedHomeSuffix = (key: string): void => {
  const separatorIndex = key.indexOf(':');
  if (separatorIndex === -1 || !isHomeScopableBaseKey(key.slice(0, separatorIndex))) return;
  emitSettingsDebug({ event: 'home_scoped_settings_key_malformed', settingKey: key });
};

export function createSettingsHandler(deps: SettingsHandlerDeps): SettingsHandler {
  const handlers = buildSettingsHandlers(deps);

  const runIfChanged = createSettingsWriteDedupe(
    (key) => deps.homey.settings.get(key),
  );

  const logFailure = (key: string, error: unknown): void => {
    settingsLogger.error({
      event: 'settings_handler_failed',
      settingKey: key,
      err: normalizeError(error),
    });
  };
  let queue = Promise.resolve();
  const enqueue = (key: string, keyHandler: () => Promise<void>): Promise<void> => {
    queue = queue.then(() => runIfChanged(
      key, keyHandler, () => deps.recoverCapacitySettingsAfterSkippedWrite(key),
    )).catch((error) => logFailure(key, error));
    return queue;
  };
  // Reconcile every batch because another key can load an intermediate Managed map.
  const managedDeviceSync = createDebouncedSyncScheduler({
    debounceMs: 500,
    maxWaitMs: 3_000,
    run: () => enqueue(
      MANAGED_DEVICES,
      () => syncReparsedDeviceSettings(deps, MANAGED_DEVICES, 'managed_devices_change'),
    ),
    onError: (error) => logFailure(MANAGED_DEVICES, error),
  });
  const handler = (async (key: string) => {
    // Load-bearing synchronous edge: an async function executes through its
    // first await immediately, so rapid un-awaited POWER_SOURCE events cannot
    // collapse back to the original value before the registry observes them.
    if (key === POWER_SOURCE) deps.onHomeRuntimePowerSourceObserved();
    if ([TEMPERATURE_CONTROL_DISABLED_DEVICES, TEMPERATURE_CONTROL_MODES].includes(key)) {
      deps.onTemperatureControlPolicyObserved();
    }
    if (key === HOMEY_ENERGY_METER_DEVICE_ID) {
      deps.onHomeyEnergyMeterObserved();
      deps.onMainMeterSelectionObserved();
    }
    if (key === HOMES_CONFIG || key === DEVICE_HOME_ASSIGNMENTS) {
      deps.onHomeOwnershipConfigurationObserved();
    }
    const scoped = parseHomeScopedSettingsKey(key);
    if (scoped.homeId !== MAIN_HOME_ID) {
      // Non-main-home write: route to the hook only. Falling through would run
      // the main home's handler for the base key (e.g. reload main's capacity
      // scalars for `capacity_limit_kw:<homeId>`), which must never happen.
      // Awaiting inside the try contains async-hook rejections too — the
      // settings `set` listener at the SDK seam must never see one.
      try {
        await deps.onHomeScopedSettingChanged(scoped.baseKey, scoped.homeId);
      } catch (error) {
        settingsLogger.error({
          event: 'home_scoped_settings_hook_failed',
          settingKey: key,
          err: normalizeError(error),
        });
      }
      return;
    }
    logMalformedHomeSuffix(key);
    // `scoped.homeId === MAIN_HOME_ID` implies `scoped.baseKey === key`, so
    // main-home dispatch below uses the original key.
    deps.noteCapacitySettingWritten(key);
    // Wait outside the queue so the batch can join it once the writes settle.
    if (key === MANAGED_DEVICES) {
      await managedDeviceSync.schedule();
      return;
    }
    if (isDeviceOverrideKey(key) && !deps.deviceOverridePlanInputs.noteWritten(key)) return;
    const keyHandler = handlers[isDeviceOverrideKey(key) ? DEVICE_OVERRIDE_PREFIX : key];
    if (keyHandler) await enqueue(key, keyHandler);
  }) as SettingsHandler;

  // eslint-disable-next-line functional/immutable-data
  return Object.assign(handler, {
    stop: (): void => {
      managedDeviceSync.stop();
      deps.dailyBudget.stop();
    },
  });
}

function buildSettingsHandlers(deps: SettingsHandlerDeps): SettingsHandlerMap {
  return {
    ...deps.dailyBudget.handlers,
    ...buildCapacitySettingsHandlers(deps),
    ...buildPriceSettingsHandlers(deps),
    ...buildMiscSettingsHandlers(deps),
  };
}

/**
 * Keys whose change must RE-PARSE the device snapshot before the plan rebuild,
 * because each one changes how a device parses — its control profile, its
 * native wiring, its driver identity — rather than only how the planner reads an
 * already-parsed device. Rebuilding the plan alone
 * would replan against the previous parse.
 *
 * The reason strings are the established log vocabulary for these changes and
 * are load-bearing for log review; keep them verbatim when adding a key.
 */
const SNAPSHOT_REPARSE_SETTINGS: readonly (readonly [string, string])[] = [
  [CHARGING_PHASE_SETTINGS_KEY, 'charging_phase_control_change'],
  [CONTROLLABLE_DEVICES, 'controllable_devices_change'],
  [DEVICE_POWER_SOURCES, 'device_power_source_change'],
  [LAST_RESORT_DEVICES, 'last_resort_devices_change'],
  [DEVICE_BINARY_SWITCHES, 'device_binary_switch_change'],
  [DEVICE_TEMPERATURE_SOURCES, 'device_temperature_source_change'],
  [NATIVE_EV_WIRING_DEVICES, 'native_ev_wiring_change'],
  [DEVICE_DRIVER_OVERRIDES, 'device_driver_override_change'],
  [DEVICE_CONTROL_PROFILES, 'device_control_profile_change'],
  [DEVICE_TARGET_POWER_CONFIGS, 'device_target_power_change'],
  [DEVICE_POWER_CONTROL_MODES, 'device_power_control_mode_change'],
  [DEVICE_TARGET_POWER_REACHABILITY, 'device_target_power_reachability_change'],
  // A charger's battery-level source is chosen at parse: once a car is
  // selected, a battery capability on the charger device and the Flow card are ignored. Without
  // a re-parse the dropped source kept feeding boost and Smart tasks until the
  // next scheduled refresh.
  [EV_CAR_ASSOCIATIONS, 'ev_car_associations_change'],
  [EV_CAR_CURRENT_LIMITS, 'ev_car_current_limits_change'],
  [EV_CHARGER_CURRENT_LIMITS, 'ev_charger_current_limits_change'],
];

async function syncReparsedDeviceSettings(deps: SettingsHandlerDeps, key: string, reason: string): Promise<void> {
  deps.loadCapacitySettings();
  await refreshSnapshotWithLog(deps, reason);
  await rebuildPlanFromSettings(deps, key);
}

function buildSnapshotReparseHandlers(deps: SettingsHandlerDeps): SettingsHandlerMap {
  return Object.fromEntries(SNAPSHOT_REPARSE_SETTINGS.map(([key, reason]) => [
    key, () => syncReparsedDeviceSettings(deps, key, reason),
  ]));
}

function buildCapacitySettingsHandlers(deps: SettingsHandlerDeps): SettingsHandlerMap {
  return {
    mode_device_targets: async () => handleModeTargetsChange(deps),
    [OPERATING_MODE_SETTING]: async () => handleModeTargetsChange(deps),
    mode_aliases: async () => {
      deps.loadCapacitySettings();
      // Initialized meter areas own their aliases; this only keeps a legacy
      // follower coherent until marker-last migration succeeds.
      deps.rebuildHomeRuntimePlansForModeChange();
    },
    capacity_priorities: async () => {
      deps.loadCapacitySettings();
      await rebuildPlanFromSettings(deps, 'capacity_priorities');
      // Initialized meter areas own their priorities; fan out only to a
      // pre-migration follower.
      deps.rebuildHomeRuntimePlansForModeChange();
    },
    ...buildSnapshotReparseHandlers(deps),
    [TEMPERATURE_CONTROL_MODES]: async () => {
      deps.loadCapacitySettings();
      await refreshSnapshotWithLog(deps, 'temperature_control_mode_change');
      await rebuildPlanFromSettings(deps, TEMPERATURE_CONTROL_MODES);
      deps.rebuildAllHomeRuntimePlansForDeviceControlChange();
    },
    // A device override was started, changed or ended early, under any device's
    // key. Running out needs no event: each build reads whether it is in force.
    [DEVICE_OVERRIDE_PREFIX]: async () => {
      await rebuildPlanFromSettings(deps, DEVICE_OVERRIDE_PREFIX);
      deps.rebuildAllHomeRuntimePlansForDeviceControlChange();
    },
    [TEMPERATURE_CONTROL_DISABLED_DEVICES]: async () => {
      // Load synchronously before the first await: every actuator reads this
      // live map at its final setup-layer fence, so an already-queued target or
      // step continuation loses authority immediately when this handler starts.
      deps.loadCapacitySettings();
      await refreshSnapshotWithLog(deps, 'temperature_control_disabled_change');
      await rebuildPlanFromSettings(deps, TEMPERATURE_CONTROL_DISABLED_DEVICES);
      // The setting is global and applies to every initialized meter-area
      // runtime, not only legacy areas that still follow Main's mode catalog.
      deps.rebuildAllHomeRuntimePlansForDeviceControlChange();
    },
    [BUDGET_EXEMPT_DEVICES]: async () => {
      deps.loadCapacitySettings();
      await refreshSnapshotWithLog(deps, 'budget_exemption_change');
      deps.dailyBudget.refresh();
      await rebuildPlanFromSettings(deps, BUDGET_EXEMPT_DEVICES);
    },
    [DEVICE_PHASE_CONNECTIONS]: async () => {
      deps.loadCapacitySettings();
      await rebuildPlanFromSettings(deps, DEVICE_PHASE_CONNECTIONS);
    },
    [RESPECT_EXTERNAL_OFF_DEVICES]: async () => {
      // Clear holds for de-opted devices BEFORE the rebuild, so the same rebuild
      // that observes the new config also sees those devices manageable again.
      deps.releaseDeOptedExternalOffHolds();
      // No snapshot refresh: the opt-in changes neither which devices are
      // fetched nor how they parse. It is read live at detection time, and
      // `externalOffHoldActive` is re-resolved from the cached snapshot by the
      // rebuild below.
      await rebuildPlanFromSettings(deps, RESPECT_EXTERNAL_OFF_DEVICES);
      // The opt-in and the hold store are global and keyed on device, so a held
      // device in a meter area is replanned by that area's runtime, not by the
      // rebuild above.
      deps.rebuildAllHomeRuntimePlansForDeviceControlChange();
    },
    [BATTERY_CONTROL_DEVICES]: async () => {
      // This is the battery's Managed toggle. The owner applies it first: it
      // hands back a battery the owner turned off, and drops the takeover
      // record of one turned back on. The re-parse then stamps the battery's
      // new Managed state on the snapshot. Price control decides now and
      // metered control reads it on the next meter-driven decision.
      deps.applyBatteryControlSettings();
      await refreshSnapshotWithLog(deps, 'battery_control_devices_change');
      await deps.rebuildPlanFromCache(BATTERY_CONTROL_DEVICES, 'price_only');
    },
    [CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY]: async () => {
      await deps.rebuildPlanFromCache(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, 'price_only');
    },
    [DEVICE_START_POLICIES]: async () => {
      // Reload FIRST: the policy map reaches the planner through the capacity
      // settings snapshot, so a rebuild before the adoption would replan against
      // the map the owner just replaced.
      deps.loadCapacitySettings();
      // A start-policy grant can form or dissolve a shared charging installation.
      await refreshSnapshotWithLog(deps, 'device_start_policies_change');
      await rebuildPlanFromSettings(deps, DEVICE_START_POLICIES);
      deps.rebuildAllHomeRuntimePlansForDeviceControlChange();
    },
    [DEVICE_EXPECTED_POWER_OVERRIDES]: async () => {
      // Reload FIRST: expected power is resolved during the device parse
      // (`lib/device/devicePowerEstimate.ts`) from the in-memory override map,
      // so a snapshot refreshed before the adoption would re-parse against the
      // figure the owner just replaced.
      deps.reloadExpectedPowerOverrides();
      await refreshSnapshotWithLog(deps, 'expected_power_override_change');
      await rebuildPlanFromSettings(deps, DEVICE_EXPECTED_POWER_OVERRIDES);
      // The override map is global and keyed on device, not on meter area, so a
      // device assigned to a sub-home is replanned by that home's runtime and
      // not by the rebuild above. Without this fan-out it would keep sizing
      // against the figure the owner just replaced until the next restart.
      deps.rebuildAllHomeRuntimePlansForDeviceControlChange();
    },
    [TEMPERATURE_BOOST_SETTINGS]: async () => {
      deps.loadCapacitySettings();
      await rebuildPlanFromSettings(deps, TEMPERATURE_BOOST_SETTINGS);
    },
    [EV_SMART_TASK_SETTINGS]: async () => {
      deps.loadCapacitySettings();
    },
    [EV_CHARGING_SESSION_SMOOTHING]: async () => {
      deps.loadCapacitySettings();
    },
    [EV_BOOST_SETTINGS]: async () => {
      deps.loadCapacitySettings();
      await rebuildPlanFromSettings(deps, EV_BOOST_SETTINGS);
    },
    [EV_CHARGE_TARGET_SETTINGS]: async () => {
      deps.loadCapacitySettings();
      await rebuildPlanFromSettings(deps, EV_CHARGE_TARGET_SETTINGS);
    },
    [CAPACITY_ENABLED]: async () => handlePowerLimitsChange(deps),
    [GRID_IMPORT_ENABLED]: async () => handlePowerLimitsChange(deps),
    [GRID_IMPORT_LIMIT_KW]: async () => handlePowerLimitsChange(deps),
    [MAIN_FUSE_SUPPLY]: async () => handlePowerLimitsChange(deps),
    [MAIN_FUSE_AMPS]: async () => handlePowerLimitsChange(deps),
    [CAPACITY_LIMIT_KW]: async () => handleCapacityLimitChange(deps),
    [CAPACITY_MARGIN_KW]: async () => handleCapacityLimitChange(deps),
    [CAPACITY_PERIOD_MINUTES]: async () => handleCapacityLimitChange(deps),
    [CAPACITY_FOLLOW_MONTH_PEAK]: async () => handleCapacityLimitChange(deps),
    [CAPACITY_TARIFF]: async () => handleCapacityLimitChange(deps),
    [CAPACITY_DRY_RUN]: async () => {
      deps.loadCapacitySettings();
      await rebuildPlanFromSettings(deps, 'capacity_dry_run');
    },
    [OVERSHOOT_BEHAVIORS]: async () => {
      deps.loadCapacitySettings();
      // The plan reads the current shed policy from configuration.
      await rebuildPlanFromSettings(deps, OVERSHOOT_BEHAVIORS);
      // The global behavior map is also read by every sub-home plan. This is
      // especially important when a deferred temperature-only-device seed
      // finally succeeds: a silent/Flow-backed area may have no later meter
      // event to replace its previously committed turn_off default.
      deps.rebuildHomeRuntimePlansForModeChange();
    },
    refresh_target_devices_snapshot: async () => {
      await refreshSnapshotWithLog(deps, 'manual_snapshot_refresh');
    },
  };
}

function buildPriceSettingsHandlers(deps: SettingsHandlerDeps): SettingsHandlerMap {
  return {
    refresh_nettleie: async () => {
      try {
        await deps.priceService.refreshGridTariffData(true);
      } catch (error) {
        settingsLogger.error({
          event: 'grid_tariff_refresh_failed',
          err: normalizeError(error),
        });
      }
    },
    refresh_spot_prices: async () => {
      try {
        await deps.priceService.refreshSpotPrices(true);
      } catch (error) {
        settingsLogger.error({
          event: 'spot_prices_refresh_failed',
          err: normalizeError(error),
        });
      }
    },
    [PRICE_SCHEME]: async () => {
      deps.syncGridTariffSelection();
      // A new source has nothing mirrored yet — on Homey Energy that means the
      // owner's price formula and, if they price export from Homey, its feed-in
      // terms. Rebuilding alone would leave the home unpriced until the next
      // three-hourly refresh; fetch first, then rebuild on what arrived.
      await deps.priceService.refreshSpotPrices(true);
      await refreshPriceDerivedState(deps);
    },
    [SWEDEN_TARIFF]: async () => {
      deps.syncGridTariffSelection();
      await refreshPriceDerivedState(deps);
    },
    [SWEDEN_PRICE_AREA]: async () => {
      // Discard the previous area's prices before waiting for its replacement.
      await refreshPriceDerivedState(deps);
      await deps.priceService.refreshSpotPrices(true);
      await refreshPriceDerivedState(deps);
    },
    [SWEDEN_PROVIDER_SURCHARGE]: async () => refreshPriceDerivedState(deps),
    [POWERHOUR_DEVICE_ID]: async () => {
      // A different device is a different bidding zone, so the stored days are
      // another home's prices until the source has read the new one. Fetch
      // first — the refresh is what clears them — then rebuild on what arrived.
      await deps.priceService.refreshSpotPrices(true);
      await refreshPriceDerivedState(deps);
    },
    [PV_FORECAST_SOURCE]: async () => {
      // Recompute first so the flip takes effect with whatever each source
      // already holds; the kicked probe's own completion hook recomputes again
      // when fresh Homey points land.
      deps.onPvForecastSourceObserved();
      await refreshPriceDerivedState(deps);
    },
    [NORWAY_PRICE_MODEL]: async () => {
      await refreshPriceDerivedState(deps);
    },
    // Another price area is another bidding zone: until its spot prices are
    // fetched, every Norway price would be the old area's. Fetch first, then
    // rebuild on what arrived, as for a new Power by the Hour device.
    price_area: async () => {
      await deps.priceService.refreshSpotPrices(true);
      await refreshPriceDerivedState(deps);
    },
    provider_surcharge: async () => refreshPriceDerivedState(deps),
    price_threshold_percent: async () => refreshPriceDerivedState(deps),
    price_min_diff_ore: async () => refreshPriceDerivedState(deps),
    [EXPORT_PRICE_ENABLED]: async () => refreshPriceDerivedState(deps),
    // Pointing the export price at Homey means PELS has terms to FETCH, not
    // just a value to re-read: without this the owner's choice would sit
    // unpriced until the next three-hourly refresh.
    [EXPORT_PRICE_SOURCE]: async () => {
      await deps.priceService.refreshSpotPrices(true);
      await refreshPriceDerivedState(deps);
    },
    [EXPORT_SPOT_FACTOR]: async () => refreshPriceDerivedState(deps),
    [EXPORT_FIXED]: async () => refreshPriceDerivedState(deps),
    [PRICE_OPTIMIZATION_SETTINGS]: async () => {
      deps.priceService.loadPriceOptimizationSettings();
      // The plan reads the current price settings when resolving setpoints.
      // Apply the edit immediately, including homes with infrequent Flow meter readings.
      await rebuildPlanFromSettings(deps, PRICE_OPTIMIZATION_SETTINGS);
    },
    [MAIN_POWER_CONTROL_MODE]: async () => {
      deps.priceService.updateCombinedPrices();
      await rebuildPlanFromSettings(deps, MAIN_POWER_CONTROL_MODE);
    },
    [POWER_SOURCE]: async () => handlePowerSourceChange(deps),
    [HOMEY_ENERGY_METER_DEVICE_ID]: async () => handleHomeyEnergyMeterChange(deps),
    [PRICE_OPTIMIZATION_ENABLED]: async () => {
      deps.priceService.updatePriceOptimizationEnabled(true);
      deps.dailyBudget.refresh();
      await rebuildPlanFromSettings(deps, 'price_optimization_enabled');
    },
  };
}

function buildMiscSettingsHandlers(deps: SettingsHandlerDeps): SettingsHandlerMap {
  return {
    // Multi-home registry/pin writes: recompute the membership cache, then
    // reconcile the per-home capacity bundles (R7b) — membership first so a
    // freshly created bundle's plan input reads the new device partition.
    // Still deliberately NO snapshot refresh here; membership's own
    // change-gated invalidation covers the main plan.
    [HOMES_CONFIG]: async () => {
      deps.recomputeHomeMembership();
      deps.reconcileHomeRuntimes();
      // The active area-meter roster may have changed: restart the weather
      // collector so its start()-time meter-scope reconcile can invalidate the
      // learned energy signature (`lib/weather/weatherCollector.ts`). A
      // scope-neutral write (rename, zone move) restarts but forgets nothing.
      deps.reloadWeatherAdvisor();
    },
    [DEVICE_HOME_ASSIGNMENTS]: async () => {
      deps.recomputeHomeMembership();
    },
    debug_logging_enabled: async () => deps.updateDebugLoggingEnabled(true),
    [DEBUG_LOGGING_TOPICS]: async () => deps.updateDebugLoggingEnabled(true),
    [WEATHER_ADVISOR_SETTINGS]: async () => deps.reloadWeatherAdvisor(),
  };
}

async function handleModeTargetsChange(deps: SettingsHandlerDeps): Promise<void> {
  deps.loadCapacitySettings();
  try {
    await deps.refreshTargetDevicesSnapshot();
    await rebuildPlanFromSettings(deps, 'mode_targets');
  } catch (error) {
    settingsLogger.error({
      event: 'mode_targets_snapshot_refresh_failed',
      err: normalizeError(error),
    });
    await rebuildPlanFromSettings(deps, 'mode_targets_fallback');
  }
  // After the snapshot refresh (plan inputs read the same DeviceConfiguration
  // and Observer values),
  // so a sub-home's rebuild sees fresh device state alongside the new targets.
  deps.rebuildHomeRuntimePlansForModeChange();
}

async function handlePowerLimitsChange(deps: SettingsHandlerDeps): Promise<void> {
  deps.loadCapacitySettings();
  // The daily budget's hours are capped by the planning ceiling, which these
  // switches move, so the day is replanned now rather than at its next rebuild.
  deps.dailyBudget.refresh();
  await rebuildPlanFromSettings(deps, 'power_limits');
}

async function handleCapacityLimitChange(deps: SettingsHandlerDeps): Promise<void> {
  deps.loadCapacitySettings();
  const { marginKw } = deps.getCapacitySettings();
  await deps.updateOverheadToken(marginKw);
  deps.dailyBudget.refresh();
  await rebuildPlanFromSettings(deps, 'capacity_limit_or_margin');
}

async function handleDailyBudgetPriceChange(deps: SettingsHandlerDeps): Promise<void> {
  deps.dailyBudget.refresh();
  await rebuildPlanFromSettings(deps, 'daily_budget_price');
}

async function handleHomeyEnergyMeterChange(deps: SettingsHandlerDeps): Promise<void> {
  settingsLogger.info({ event: 'homey_energy_meter_changed' });
  // The meter id is read fresh per poll, so no restart is strictly required —
  // but restart's immediate pollNow() surfaces the new meter's reading within
  // seconds instead of up to 10s. No-ops unless the source is homey_energy.
  deps.restartHomeyEnergyPoll();
  // Main's measured scope changed with its meter: restart the weather
  // collector so its start()-time meter-scope reconcile can invalidate the
  // learned energy signature (`lib/weather/weatherCollector.ts`).
  deps.reloadWeatherAdvisor();
  await rebuildPlanFromSettings(deps, 'homey_energy_meter');
}

async function handlePowerSourceChange(deps: SettingsHandlerDeps): Promise<void> {
  settingsLogger.info({ event: 'power_source_changed' });
  deps.onHomeRuntimePowerSourceChanged();
  deps.restartHomeyEnergyPoll();
  // Flow and Homey Energy are different producers of the power-tracker
  // history the weather insight's kWh layer consumes, so the source is part
  // of the meter-scope fingerprint: restart the collector so its start()-time
  // reconcile can invalidate the learned energy signature
  // (`lib/weather/weatherCollector.ts`).
  deps.reloadWeatherAdvisor();
  await refreshSnapshotWithLog(deps, 'power_source_change');
  await rebuildPlanFromSettings(deps, 'power_source');
}

async function rebuildPlanFromSettings(deps: SettingsHandlerDeps, source: string): Promise<void> {
  recordSettingsRebuildRequest(source);
  await deps.rebuildPlanFromCache(source);
}

async function refreshSnapshotWithLog(deps: SettingsHandlerDeps, reasonCode: string): Promise<void> {
  try {
    await deps.refreshTargetDevicesSnapshot();
  } catch (error) {
    settingsLogger.error({
      event: 'settings_snapshot_refresh_failed',
      reasonCode,
      err: normalizeError(error),
    });
  }
}
