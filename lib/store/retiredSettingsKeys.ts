/**
 * Settings keys that nothing writes or reads any more, unset at boot.
 *
 * The SDK ships the whole settings object to Homey on every write of any key
 * (`notes/settings-key-ownership.md` § "Which store a key lives in"), so a dead
 * key costs its bytes on every write for as long as it stays. These have
 * nowhere to go: the plan snapshots and the per-device action log stopped
 * persisting to settings, and the rest belong to features since removed. The
 * snapshots and the log alone were 49 kB of a 157 kB production settings object
 * on 2026-09-26. Do not reuse these names.
 *
 * Only keys the settings still list are unset, so every boot after the cleanup
 * writes nothing. A key list that cannot be read, or an unset the SDK rejects,
 * leaves the keys for the next boot: one transient must never fail the boot
 * step this runs in.
 */
import type { SettingsPort } from '../ports/homeyRuntime';
import { getLogger } from '../logging/logger';
import { normalizeError } from '../utils/errorUtils';
import { listLegacySettingsKeys } from './legacySettingsImport';

const logger = getLogger('store/retired-settings-keys');

const RETIRED_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  'target_devices_snapshot',
  'device_plan_snapshot',
  'device_action_log_by_device',
  'app_heartbeat',
  'learned_thermostat_deadband_c',
  'overview_redesign_enabled',
  'daily_budget_breakdown_enabled',
  // Written-before markers of the calibration and EV car-link blobs, which
  // only told a fresh install from a transient settings miss; the userdata
  // store has no such miss to tell.
  'power_calibration_initialized',
  'ev_car_link_state_initialized',
  // The device pins' written-before marker and the mode-target ownership
  // ledger's staged twin: the key list tells a fresh install apart, and one
  // settings write cannot land half-way.
  'device_home_assignments_initialized',
  'mode_target_ownership_state_initialized',
  // The smart-task blob that per-device `deferred_objective.<deviceId>` keys
  // replaced in 2.11.0, and the marker of that move. The move was deleted once
  // no install ran a version that wrote the blob (2.7.0 to 2.10.x).
  'deferred_objectives',
  'deferred_objectives_perkey_migrated',
  // PELS 3.0.0 replaced the external-off hold blob with per-device keys.
  'external_off_holds',
  'external_off_holds_initialized',
  'external_off_holds_perkey_migrated',
  // A pre-release switch for meter areas (2.17.1 to 2.18.x) and the marker of
  // the cleanup that unset the EV support switch EV-by-default replaced. Both
  // were deleted once no install ran a version that needed them.
  'multi_home_enabled',
  'experimental_ev_support_enabled',
  'boot_migrations_v1_ev_setting_cleanup_done',
  // Blobs that moved to the userdata store in 3.x and whose one-shot imports
  // were deleted once no supported install still needed them (3.0.1 to
  // 3.25.1): smart-task plan history and active plans, device diagnostics,
  // weather history, power calibration, learned peaks, EV car links, the
  // price caches, the daily budget state and the learned solar forecast. The
  // price rows keep their old names in the store; as settings keys they are dead.
  'deferred_objective_plan_history',
  'deferred_objective_plan_history_v5',
  'deferred_objective_plan_history_v5_initialized',
  'deferred_objective_active_plans',
  'device_diagnostics_v1',
  'weather_history_state',
  'power_calibration',
  'device_power_peaks',
  'ev_car_link_state',
  'daily_budget_state',
  'electricity_prices',
  'electricity_prices_area',
  'nettleie_data',
  'combined_prices',
  'flow_prices_today',
  'flow_prices_tomorrow',
  'homey_prices_today',
  'homey_prices_tomorrow',
  'homey_prices_currency',
  'powerhour_prices_today',
  'powerhour_prices_tomorrow',
  'powerhour_prices_currency',
  'powerhour_prices_device',
  'pv_forecast_state',
  'pv_forecast_state_initialized',
  // The marker of the deleted boot migration that repaired unusable stepped
  // configurations.
  'boot_migrations_v2_unusable_stepped_config_repaired',
  // The single map of a Flow's temporary temperatures that per-device
  // `device_override.<deviceId>` keys replaced; its entries lasted a day.
  'temporary_temperature_targets',
]);

/**
 * Retired keys written bare for Main and suffixed `:<homeId>` per meter area:
 * the power tracker and last-controlled blobs that moved to the userdata
 * store, and the live status and shortfall that are now held in memory.
 */
const RETIRED_HOME_SCOPED_SETTINGS_KEYS: readonly string[] = [
  'power_tracker_state',
  'device_last_controlled_ms',
  'pels_status',
  'capacity_in_shortfall',
];

const isRetiredSettingsKey = (key: string): boolean => (
  RETIRED_SETTINGS_KEYS.has(key)
  || RETIRED_HOME_SCOPED_SETTINGS_KEYS.some((base) => key === base || key.startsWith(`${base}:`))
);

export const unsetRetiredSettingsKeys = (settings: SettingsPort): void => {
  const keys = listLegacySettingsKeys(settings, isRetiredSettingsKey);
  if (keys === null || keys.length === 0) return;
  try {
    for (const key of keys) settings.unset(key);
  } catch (error) {
    logger.warn({ event: 'retired_settings_keys_unset_deferred', keys, err: normalizeError(error) });
    return;
  }
  logger.info({ event: 'retired_settings_keys_unset', keys });
};
