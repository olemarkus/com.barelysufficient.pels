import Homey from 'homey';
import {
  OPERATING_MODE_SETTING,
  CAPACITY_DRY_RUN,
  CAPACITY_ENABLED, CAPACITY_TARIFF, CAPACITY_PERIOD_MINUTES, CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_LIMIT_KW, CAPACITY_TARIFF_CATALOGUE_CACHE, MAIN_POWER_CONTROL_MODE, NORWAY_PRICE_MODEL,
  PRICE_SCHEME, SWEDEN_TARIFF,
  CAPACITY_PRIORITIES,
  MAIN_HOME_ID,
  MODE_DEVICE_TARGETS,
} from '../../lib/utils/settingsKeys';
import { getAllModes } from '../../lib/utils/capacityHelpers';
import { getLogger } from '../../lib/logging/logger';
import { normalizeError } from '../../lib/utils/errorUtils';
import type { PelsStatus } from '../../lib/plan/pelsStatus';
import { currentPriceLevelsOf } from '../../lib/price/currentPriceLevels';
import type { CurrentPriceSample } from '../../lib/price/priceLevelUtils';
import { PriceLevel } from '../../lib/price/priceLevels';
import { planStatusRegistryOf } from '../../lib/plan/planStatusRegistry';
import { readPelsHost } from '../../lib/app/pelsHost';
import type { InsightsGroup } from '../../lib/app/insightsConfiguration';
import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import { METER_FAILED, PENDING_METER, saveMeter } from './meter';
import { groupIds, readSelection, removedReadings, SELECTION, selectedReadings, SUGGESTIONS } from './readings';
import { readSimulationMode } from './simulation';
import { statusReadings } from './statusReadings';
import { TariffReadings } from './tariffReadings';
import { InsightsSetupWarning } from './setupWarning';
import { buildModeEnumValues, type ModeEnumValue } from './modeEnum';

const deviceLogger = getLogger('driver/pels-insights');

const TARIFF_SETTINGS = new Set<string>([
  CAPACITY_ENABLED, CAPACITY_TARIFF, CAPACITY_PERIOD_MINUTES, CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_LIMIT_KW, CAPACITY_TARIFF_CATALOGUE_CACHE, MAIN_POWER_CONTROL_MODE, NORWAY_PRICE_MODEL,
  PRICE_SCHEME, SWEDEN_TARIFF,
]);

const LEGACY_CAPABILITIES = [
  'mode_indicator',
  'pels_shortfall',
  'pels_headroom',
  'pels_hourly_limit_kw',
  'pels_hourly_usage',
  'pels_daily_budget_remaining_kwh',
  'pels_daily_budget_exceeded',
  'pels_limit_reason',
  'pels_controlled_power',
  'pels_uncontrolled_power',
  'pels_price_level',
  'pels_devices_on',
  'pels_devices_off',
];

// Entries are NEVER retired on an install-age argument. `removeDeprecatedCapability`
// swallows a failed `removeCapability` (logs and continues), so "every install has
// booted with this entry listed" proves the removal was ATTEMPTED, not that it
// succeeded — this list IS the retry. A device whose removal failed transiently on
// its last boot before an entry was dropped would keep the obsolete capability
// forever, and the cost of that is far worse than carrying a few strings.
const RETIRED_CAPABILITIES = [
  'alarm_generic',
  'pels_shedding',
  'pels_daily_budget_pressure',
  'pels_daily_budget_used_kwh',
  'pels_daily_budget_allowed_kwh_now',
  'pels_insights',
];

const RETIRED_PLAN_IMAGE_IDS = [
  'plan_budget',
  'plan_budget_tomorrow',
];

const MODE_SOURCE_SETTING_KEYS: ReadonlySet<string> = new Set([
  OPERATING_MODE_SETTING,
  CAPACITY_PRIORITIES,
  MODE_DEVICE_TARGETS,
]);

const DEFAULT_MODE = 'Home';

const STATUS_RETRY_MS = 30_000;

const isMissingRetiredPlanImageError = (error: unknown): boolean => (
  error instanceof Error && /not found|invalid image/i.test(error.message)
);

class PelsInsightsDevice extends Homey.Device {
  private readonly setupWarning = new InsightsSetupWarning(this);

  private tariffs?: TariffReadings;
  private retryTariffsAt = 0;

  private startupCapabilities(): string[] {
    const selection: unknown = this.getStoreValue(SELECTION);
    if (selection == null) return LEGACY_CAPABILITIES;
    try {
      return selectedReadings(readSelection(selection, groupIds));
    } catch {
      // A damaged or newer marker must not expand the owner's selection.
      return ['mode_indicator'];
    }
  }

  private async addReadings(readings: string[]): Promise<void> {
    for (const capability of readings) {
      if (this.destroyed) throw new Error('The device is restarting. Try again.');
      if (!this.hasCapability(capability)) await this.addCapability(capability);
    }
  }

  async changeReadings(groups: InsightsGroup[], installed: string[], seen: InsightsGroup[]): Promise<void> {
    const repair = this.updateQueue.then(async () => {
      if (this.destroyed || JSON.stringify(this.getCapabilities()) !== JSON.stringify(installed)) {
        throw new Error('The readings changed. Check again.');
      }
      // Restart can resume additions. Only this confirmed operation can delete history.
      await this.setStoreValue(SELECTION, groups);
      await this.addReadings(selectedReadings(groups));
      for (const id of removedReadings(installed, groups)) {
        if (this.destroyed) throw new Error('The device is restarting. Try again.');
        await this.removeCapability(id);
      }
      await this.setStoreValue(SUGGESTIONS, seen);
      await this.applyLatestStatus();
      await this.refreshPrices();
      await this.refreshTariffReadings();
      await this.setupWarning.recheck();
    });
    // Report failure to the open session without blocking future publications.
    this.updateQueue = repair.catch(() => undefined);
    return repair;
  }

  /**
   * Save the meter chosen in pairing. The device only starts once the user has
   * added it, so the choice is final here. It stays pending until the outcome is
   * stored: a restart in between saves it again instead of losing it silently.
   */
  private async savePendingMeter(): Promise<void> {
    const pending: unknown = this.getStoreValue(PENDING_METER);
    if (pending == null) return;
    try {
      await saveMeter(this.homey, pending);
      await this.unsetStoreValue(PENDING_METER);
      await this.meterSaved();
    } catch (error) {
      deviceLogger.error({ event: 'pels_insights_meter_setup_failed', err: normalizeError(error) });
      await this.setStoreValue(METER_FAILED, true);
      await this.unsetStoreValue(PENDING_METER);
      await this.setupWarning.recheck();
    }
  }

  async meterSaved(): Promise<void> {
    if (this.getStoreValue(METER_FAILED)) await this.unsetStoreValue(METER_FAILED);
    await this.setupWarning.recheck();
  }

  private startTariffs(): void {
    const host = readPelsHost(this.homey);
    if (!host?.subscribeMeterMonthlyPeak) return;
    this.tariffs = new TariffReadings(host, (id) => this.hasCapability(id), async (id, value) => {
      if (this.destroyed || !this.hasCapability(id) || this.getCapabilityValue(id) === value) return;
      await this.setCapabilityValue(id, value);
    }, () => this.enqueueTariffs(), () => readHomeOperatingMode(this.homey.settings)?.mode);
  }

  private enqueueTariffs(): void {
    void this.enqueueOnce('tariffs', () => this.refreshTariffReadings());
  }

  private async refreshTariffReadings(): Promise<void> {
    if (this.destroyed) return;
    try {
      if (!this.tariffs) this.startTariffs();
      await this.tariffs?.refresh();
    } catch (error) {
      this.retryTariffsAt = Date.now() + 30_000;
      deviceLogger.error({ event: 'pels_insights_tariff_refresh_failed', err: normalizeError(error) });
    }
  }

  private async removeDeprecatedCapability(capability: string): Promise<void> {
    if (!this.hasCapability(capability)) return;
    try {
      await this.removeCapability(capability);
    } catch (error) {
      deviceLogger.error({
        event: 'pels_insights_remove_deprecated_capability_failed',
        capability,
        err: normalizeError(error),
      });
    }
  }

  private async removeRetiredPlanImagesFromDevice(): Promise<void> {
    if (!this.homey.images?.getImage) return;

    for (const imageId of RETIRED_PLAN_IMAGE_IDS) {
      try {
        const image = this.homey.images.getImage(imageId);
        await image.unregister();
      } catch (error) {
        if (isMissingRetiredPlanImageError(error)) continue;
        deviceLogger.error({
          event: 'pels_insights_remove_retired_plan_image_failed',
          imageId,
          err: normalizeError(error),
        });
      }
    }
  }

  async onInit(): Promise<void> {
    await this.addReadings(this.startupCapabilities());

    for (const capability of RETIRED_CAPABILITIES) {
      await this.removeDeprecatedCapability(capability);
    }

    await this.refreshModeOptions();
    // Teardown can land during any await here. A subscription made after it
    // would never be dropped.
    if (this.destroyed) return;
    // A plan may predate the current price period. Only the price clock
    // writes these readings, including the replay for a newly paired device.
    this.unsubscribePrice = currentPriceLevelsOf(this.homey.app)?.subscribe(() => {
      void this.enqueueOnce('prices', () => this.refreshPrices());
    }) ?? null;
    await this.updateQueue;
    if (this.destroyed) return;
    // `homey.app` is the running PELS app; a shell without the registry (a
    // torn-down app) leaves the capabilities at their last values, like a
    // status that has not been published yet. Subscribed BEFORE the first
    // apply: that awaits a chain of capability writes, and a publish landing
    // during it must be heard rather than missed until the next one.
    this.unsubscribePlanStatus = planStatusRegistryOf(this.homey.app)?.subscribe((homeId) => {
      if (homeId !== MAIN_HOME_ID) return;
      void this.setupWarning.refresh();
      void this.enqueueStatus();
    }) ?? null;
    await this.enqueueStatus();
    await this.removeRetiredPlanImagesFromDevice();
    if (this.destroyed) return;

    this.registerCapabilityListener('mode_indicator', async (value: unknown) => {
      if (typeof value !== 'string' || !value.trim()) return;
      await this.commitModeSelection(value.trim());
    });

    this.homey.settings.on('set', this.onSettingChanged);
    await this.setupWarning.start();
    // Reads the meter list from Homey, which device startup must not wait for.
    void this.savePendingMeter().catch((error: unknown) => {
      deviceLogger.error({ event: 'pels_insights_meter_outcome_not_stored', err: normalizeError(error) });
    });
  }

  async onDeleted(): Promise<void> {
    await this.onUninit();
  }

  async onUninit(): Promise<void> {
    // Stop any coalesced refresh from touching the SDK after teardown.
    this.destroyed = true;
    this.homey.settings.off('set', this.onSettingChanged);
    this.unsubscribePrice?.();
    this.unsubscribePrice = null;
    this.setupWarning.stop();
    this.tariffs?.destroy();
    this.unsubscribePlanStatus?.();
    this.unsubscribePlanStatus = null;
    clearTimeout(this.statusRetry);
    if (this.modeOptionsRefreshTimer !== null) {
      clearImmediate(this.modeOptionsRefreshTimer);
      this.modeOptionsRefreshTimer = null;
    }
  }

  private destroyed = false;

  private readonly onSettingChanged = (key: string): void => {
    if (this.destroyed) return;
    this.setupWarning.settingChanged(key);
    if (TARIFF_SETTINGS.has(key)) this.enqueueTariffs();
    if (key === CAPACITY_DRY_RUN) void this.enqueueStatus();
    if (MODE_SOURCE_SETTING_KEYS.has(key)) {
      // A single priority reorder can fire many `set` events in one tick;
      // coalesce them into one refresh instead of one SDK roundtrip each.
      this.scheduleModeOptionsRefresh();
    }
  };

  private unsubscribePrice: (() => void) | null = null;

  private unsubscribePlanStatus: (() => void) | null = null;

  // Updates run one at a time: each is a chain of awaited capability writes, and
  // two overlapping could leave the capabilities showing a mix of old and new.
  private updateQueue: Promise<void> = Promise.resolve();

  private readonly queued = new Set<'status' | 'prices' | 'tariffs'>();

  /**
   * Queue one refresh of a kind. Each reads its owner's latest value when its
   * turn comes, so changes that arrive behind a slow Repair collapse into one
   * refresh and an older value never follows a newer one.
   */
  private enqueueOnce(kind: 'status' | 'prices' | 'tariffs', refresh: () => Promise<void>): Promise<void> {
    if (this.queued.has(kind) || this.destroyed) return this.updateQueue;
    this.queued.add(kind);
    this.updateQueue = this.updateQueue.then(() => {
      this.queued.delete(kind);
      return refresh();
    }).catch((error: unknown) => {
      deviceLogger.error({ event: 'pels_insights_refresh_failed', err: normalizeError(error) });
    });
    return this.updateQueue;
  }

  async refreshPrices(): Promise<void> {
    const sample = currentPriceLevelsOf(this.homey.app)?.read();
    if (sample) await this.applyPrices(sample);
  }

  private async applyPrices({ level, prices }: CurrentPriceSample): Promise<void> {
    await this.writePrice('pels_price_level', level === PriceLevel.UNKNOWN ? null : level);
    await this.writePrice('pels_price_now', prices?.importPrice ?? null, prices?.unit);
    await this.writePrice('pels_export_price_now', prices?.exportPrice ?? null, prices?.unit);
  }

  private async writePrice(capability: string, value: string | number | null, unit?: string): Promise<void> {
    try {
      if (this.destroyed || !this.hasCapability(capability)) return;
      const previous: unknown = this.getCapabilityValue(capability);
      if (unit !== undefined && value !== null && !this.hasPriceUnit(capability, unit)) {
        // Never relabel a value left behind by a different price source.
        if (previous != null) await this.setCapabilityValue(capability, null);
        if (this.destroyed) return;
        await this.setCapabilityOptions(capability, { units: { en: unit } });
      } else if (previous === value) {
        return;
      }
      if (!this.destroyed) await this.setCapabilityValue(capability, value);
    } catch (error) {
      deviceLogger.error({ event: 'pels_insights_update_price_failed', capability, err: normalizeError(error) });
    }
  }

  private hasPriceUnit(capability: string, unit: string): boolean {
    let options: unknown;
    try {
      options = this.getCapabilityOptions(capability);
    } catch (error) {
      // Homey can throw for an installed reading until its first options write.
      if (normalizeError(error).message !== `Invalid Capability: ${capability}`) throw error;
      return unit === '';
    }
    if (!options || typeof options !== 'object' || !('units' in options)) return unit === '';
    const units = options.units;
    if (typeof units === 'string') return units === unit;
    return units !== null && typeof units === 'object' && 'en' in units && units.en === unit;
  }

  private statusRetry?: ReturnType<typeof setTimeout>;

  private enqueueStatus(): Promise<void> {
    return this.enqueueOnce('status', async () => {
      await this.applyLatestStatus();
      if (Date.now() >= this.retryTariffsAt) await this.refreshTariffReadings();
    });
  }

  private async applyLatestStatus(): Promise<void> {
    await this.refreshSimulationMode();
    const read = planStatusRegistryOf(this.homey.app)?.read(MAIN_HOME_ID);
    if (read?.state === 'resolved') await this.updateFromStatus(read.status);
  }

  private async refreshSimulationMode(): Promise<void> {
    const id = 'pels_simulation_mode';
    const simulating = readSimulationMode(this.homey);
    if (this.destroyed || simulating === undefined || !this.hasCapability(id)
      || this.getCapabilityValue(id) === simulating) return;
    try {
      await this.setCapabilityValue(id, simulating);
    } catch (error) {
      deviceLogger.error({ event: 'pels_insights_update_simulation_mode_failed', err: normalizeError(error) });
    }
  }

  private modeOptionsRefreshTimer: ReturnType<typeof setImmediate> | null = null;

  private modeOptionsRefreshInFlight = false;

  private modeOptionsRefreshPending = false;

  // Serialized snapshot of the last `setCapabilityOptions` values we applied, so
  // a refresh that resolves to the same option set skips the SDK roundtrip.
  private lastAppliedModeOptions: string | null = null;

  private scheduleModeOptionsRefresh(): void {
    if (this.destroyed) return;
    // Record that a refresh is owed, then only arm a flush when one isn't already
    // scheduled or running — a write landing mid-flight sets the pending flag so the
    // in-flight loop re-runs against the latest settings rather than racing a second
    // overlapping refresh (which could clobber lastAppliedModeOptions out of order).
    this.modeOptionsRefreshPending = true;
    if (this.modeOptionsRefreshTimer !== null || this.modeOptionsRefreshInFlight) return;
    this.modeOptionsRefreshTimer = setImmediate(() => {
      void this.runCoalescedModeOptionsRefresh();
    });
  }

  private async runCoalescedModeOptionsRefresh(): Promise<void> {
    this.modeOptionsRefreshTimer = null;
    if (this.destroyed || this.modeOptionsRefreshInFlight) return;
    this.modeOptionsRefreshInFlight = true;
    try {
      while (this.modeOptionsRefreshPending && !this.destroyed) {
        this.modeOptionsRefreshPending = false;
        await this.refreshModeOptions();
      }
    } finally {
      this.modeOptionsRefreshInFlight = false;
    }
  }

  private modeSelectionSeq = 0;

  private async commitModeSelection(mode: string): Promise<void> {
    // Sequence each selection so a stale failed write cannot revert the tile
    // over a newer tap. Rapid taps trigger overlapping read-modify-write cycles;
    // the async revert below must only fire when this is still the latest one.
    const requestSeq = ++this.modeSelectionSeq;
    // Capture the mode the runtime is currently committed to *before* writing,
    // so we can roll the tile back if the settings write is rejected. The
    // settings store still holds the old value on failure (the write did not
    // land), so this is the value the runtime will keep acting on.
    const committedMode = this.getActiveMode();
    try {
      // `ManagerSettings.set` is typed as returning `void`; resolving through a
      // Promise turns any synchronous throw into a catchable rejection without
      // awaiting a non-thenable.
      await Promise.resolve(this.homey.settings.set(OPERATING_MODE_SETTING, mode));
    } catch (error) {
      deviceLogger.error({
        event: 'pels_insights_commit_mode_selection_failed',
        mode,
        err: normalizeError(error),
      });
      // Revert the tile to the runtime's true mode so it cannot
      // display a mode the controller never adopted — but only if no newer
      // selection has started, so we don't clobber a later successful tap.
      if (requestSeq === this.modeSelectionSeq) {
        await this.updateMode(committedMode);
      }
      // Homey tells the user, or the Flow, that the change failed.
      throw new Error('PELS could not change the mode. Try again.', { cause: error });
    }
  }

  private getActiveMode(): string {
    const raw: unknown = this.homey.settings.get(OPERATING_MODE_SETTING);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_MODE;
  }

  private getConfiguredModes(): Set<string> {
    const activeMode = this.getActiveMode();
    const priorities = (this.homey.settings.get(CAPACITY_PRIORITIES) as Record<string, Record<string, number>>) || {};
    const targets = (this.homey.settings.get(MODE_DEVICE_TARGETS) as Record<string, Record<string, number>>) || {};
    return getAllModes(activeMode, priorities, targets);
  }

  async refreshModeOptions(): Promise<void> {
    const activeMode = this.getActiveMode();
    const values = buildModeEnumValues(activeMode, this.getConfiguredModes());
    await this.applyModeOptions(values);
    if (this.destroyed) return;
    await this.updateMode(activeMode);
  }

  private async applyModeOptions(values: ModeEnumValue[]): Promise<void> {
    // Skip the SDK roundtrip when the effective option set is unchanged.
    const serialized = JSON.stringify(values);
    if (serialized === this.lastAppliedModeOptions) return;
    try {
      await this.setCapabilityOptions('mode_indicator', { values });
      // Late-resolving write after teardown must not touch state.
      if (this.destroyed) return;
      this.lastAppliedModeOptions = serialized;
    } catch (error) {
      if (this.destroyed) return;
      deviceLogger.error({
        event: 'pels_insights_refresh_mode_options_failed',
        err: normalizeError(error),
      });
    }
  }

  async updateMode(mode: string): Promise<void> {
    try {
      await this.setCapabilityValue('mode_indicator', mode);
    } catch (error) {
      deviceLogger.error({
        event: 'pels_insights_update_mode_failed',
        mode,
        err: normalizeError(error),
      });
    }
  }

  async updateFromStatus(status: PelsStatus): Promise<void> {
    clearTimeout(this.statusRetry);
    let failed = false;
    for (const [id, value] of statusReadings(status)) {
      if (this.destroyed) return;
      // Each write stands alone: one rejected capability must not leave the
      // rest, Manual action needed among them, showing an older status.
      try {
        if (this.hasCapability(id)) await this.setCapabilityValue(id, value);
      } catch (error) {
        failed = true;
        deviceLogger.error({
          event: 'pels_insights_update_status_capabilities_failed',
          capability: id,
          err: normalizeError(error),
        });
      }
    }
    if (!failed || this.destroyed) return;
    // A silent meter publishes one status and then none until it reads again,
    // so a figure that failed to clear would stand for the whole outage.
    this.statusRetry = setTimeout(() => { void this.enqueueStatus(); }, STATUS_RETRY_MS);
    this.statusRetry.unref();
  }
}

export = PelsInsightsDevice;
