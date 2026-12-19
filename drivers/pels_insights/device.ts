import Homey from 'homey';
import {
  OPERATING_MODE_SETTING,
  CAPACITY_ENABLED, CAPACITY_TARIFF, CAPACITY_PERIOD_MINUTES, CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_LIMIT_KW, CAPACITY_TARIFF_CATALOGUE_CACHE, MAIN_POWER_CONTROL_MODE, NORWAY_PRICE_MODEL,
  PRICE_SCHEME, SWEDEN_TARIFF,
  CAPACITY_PRIORITIES,
  MODE_DEVICE_TARGETS,
} from '../../lib/utils/settingsKeys';
import { getAllModes } from '../../lib/utils/capacityHelpers';
import { getLogger } from '../../lib/logging/logger';
import { normalizeError } from '../../lib/utils/errorUtils';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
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
import { TariffReadings } from './tariffReadings';
import { InsightsSetupWarning } from './setupWarning';
import { buildModeEnumValues, type ModeEnumValue } from './modeEnum';

const deviceLogger = getLogger('driver/pels-insights');

/**
 * The mapped capabilities mirror Main's live status (`PelsStatus`), heard
 * from the app's in-memory registry: read once at init, then on every
 * publish. `powerKnown: false` — the silent-meter fail-closed pass — omits
 * every measured figure, and the capabilities that mirror them are CLEARED
 * rather than left charting the last measured value through the outage
 * (`MEASURED_CAPABILITY_IDS`). `powerLimitKw: null` — no power limit enabled —
 * clears the capabilities that only exist against a limit the same way
 * (`LIMIT_CAPABILITY_IDS`).
 */
type CapabilityEntry = {
  key: keyof PelsStatus;
  id: string;
  type: 'string' | 'number' | 'boolean';
};

const STATUS_CAPABILITY_MAP: CapabilityEntry[] = [
  { key: 'peakDemandTargetKw', id: 'pels_peak_demand_target', type: 'number' },
  { key: 'solarSurplusKw', id: 'pels_solar_surplus', type: 'number' },
  { key: 'headroomKw', id: 'pels_headroom', type: 'number' },
  { key: 'powerLimitKw', id: 'pels_hourly_limit_kw', type: 'number' },
  { key: 'hourlyUsageKwh', id: 'pels_hourly_usage', type: 'number' },
  { key: 'dailyBudgetRemainingKwh', id: 'pels_daily_budget_remaining_kwh', type: 'number' },
  { key: 'dailyBudgetExceeded', id: 'pels_daily_budget_exceeded', type: 'boolean' },
  { key: 'limitReason', id: 'pels_limit_reason', type: 'string' },
  { key: 'capacityShortfall', id: 'pels_shortfall', type: 'boolean' },
  { key: 'controlledKw', id: 'pels_controlled_power', type: 'number' },
  { key: 'uncontrolledKw', id: 'pels_uncontrolled_power', type: 'number' },
  { key: 'devicesOn', id: 'pels_devices_on', type: 'number' },
  { key: 'devicesOff', id: 'pels_devices_off', type: 'number' },
];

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

// The status figures that exist only on a measured plan (`lib/plan/pelsStatus.ts`,
// `resolveMeasuredStatusFields`). Absent from the blob while the meter is
// silent — and a capability that keeps its last value then is a dashboard or a
// Flow reading available power the house does not have.
const MEASURED_CAPABILITY_IDS: readonly string[] = [
  'pels_headroom', 'pels_controlled_power', 'pels_uncontrolled_power',
];

// The status figures that exist only against an enabled power limit. With no
// limit on, the blob carries `powerLimitKw: null` and omits `headroomKw` (there
// is nothing to have headroom against); keeping their last values would chart
// a limit the owner turned off, and room under it.
const LIMIT_CAPABILITY_IDS: readonly string[] = [
  'pels_headroom', 'pels_hourly_limit_kw',
];

const shouldClearCapability = (status: PelsStatus, id: string): boolean => (
  status.operatingMode === 'price_only'
  || id === 'pels_peak_demand_target' || id === 'pels_solar_surplus'
  || id === 'pels_daily_budget_remaining_kwh' || id === 'pels_daily_budget_exceeded'
  || (status.powerKnown === false && MEASURED_CAPABILITY_IDS.includes(id))
  || (status.powerLimitKw === null && LIMIT_CAPABILITY_IDS.includes(id))
);

const shouldSetCapability = (value: unknown, type: CapabilityEntry['type']) => {
  if (type === 'string') return typeof value === 'string' && value.length > 0;
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === 'boolean';
};

const isMissingRetiredPlanImageError = (error: unknown): boolean => (
  error instanceof Error && /not found|invalid image/i.test(error.message)
);

class PelsInsightsDevice extends Homey.Device {
  private readonly setupWarning = new InsightsSetupWarning(this);

  private tariffs?: TariffReadings;
  private tariffsQueued = false;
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
    const repair = this.statusApplyQueue.then(async () => {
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
      const status = planStatusRegistryOf(this.homey.app)?.read(MAIN_HOME_ID);
      if (status?.state === 'resolved') await this.updateFromStatus(status.status);
      await this.refreshPricesAfterRepair();
      await this.refreshTariffReadings();
      await this.setupWarning.recheck();
    });
    // Report failure to the open session without blocking future publications.
    this.statusApplyQueue = repair.catch(() => undefined);
    return repair;
  }

  async onAdded(): Promise<void> {
    const pending: unknown = this.getStoreValue(PENDING_METER);
    if (pending == null) return;
    try {
      await this.unsetStoreValue(PENDING_METER);
      await saveMeter(this.homey, pending);
      await this.meterSaved();
    } catch (error) {
      deviceLogger.error({ event: 'pels_insights_meter_setup_failed', err: normalizeError(error) });
      await this.setStoreValue(METER_FAILED, true);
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
    if (this.tariffsQueued || this.destroyed) return;
    this.tariffsQueued = true;
    void this.enqueueUpdate(() => {
      this.tariffsQueued = false;
      return this.refreshTariffReadings();
    });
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
    // A plan may predate the current price period. Only the price clock
    // writes these readings, including the replay for a newly paired device.
    this.unsubscribePrice = currentPriceLevelsOf(this.homey.app)?.subscribe((sample) => {
      void this.enqueueUpdate(() => this.applyPrices(sample));
    }) ?? null;
    await this.statusApplyQueue;
    // `homey.app` is the running PELS app; a shell without the registry (a
    // torn-down app) leaves the capabilities at their last values, like a
    // status that has not been published yet. Subscribed BEFORE the initial
    // read is applied: the apply awaits a chain of capability writes, and a
    // publish landing during it must be heard rather than missed until the
    // next one. Every apply goes through `applyStatus`, so the two land in
    // publish order rather than interleaving their capability writes.
    const planStatuses = planStatusRegistryOf(this.homey.app);
    this.unsubscribePlanStatus = planStatuses?.subscribe((homeId, published) => {
      if (homeId !== MAIN_HOME_ID) return;
      void this.setupWarning.refresh();
      void this.applyStatus(published);
    }) ?? null;
    const status = planStatuses?.read(MAIN_HOME_ID);
    if (status?.state === 'resolved') await this.applyStatus(status.status);
    else this.enqueueTariffs();
    await this.statusApplyQueue;
    await this.removeRetiredPlanImagesFromDevice();

    this.registerCapabilityListener('mode_indicator', async (value: unknown) => {
      if (typeof value !== 'string' || !value.trim()) return;
      await this.commitModeSelection(value.trim());
    });

    // Teardown can land while the awaits above are pending.
    if (!this.destroyed) this.homey.settings.on('set', this.onSettingChanged);
    await this.setupWarning.start();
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
    if (MODE_SOURCE_SETTING_KEYS.has(key)) {
      // A single priority reorder can fire many `set` events in one tick;
      // coalesce them into one refresh instead of one SDK roundtrip each.
      this.scheduleModeOptionsRefresh();
    }
  };

  private unsubscribePrice: (() => void) | null = null;

  private unsubscribePlanStatus: (() => void) | null = null;

  // Statuses are applied one at a time, in publish order: an apply is a chain
  // of awaited capability writes, and two overlapping applies could leave the
  // capabilities showing a mix of an older and a newer status.
  private statusApplyQueue: Promise<void> = Promise.resolve();

  private enqueueUpdate(update: () => Promise<void>): Promise<void> {
    this.statusApplyQueue = this.statusApplyQueue.then(update).catch((error: unknown) => {
      deviceLogger.error({ event: 'pels_insights_refresh_failed', err: normalizeError(error) });
    });
    return this.statusApplyQueue;
  }

  /** Called within the serialized Repair after adding the selected capabilities. */
  async refreshPricesAfterRepair(): Promise<void> {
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

  private applyStatus(status: PelsStatus): Promise<void> {
    return this.enqueueUpdate(async () => {
      if (this.destroyed) return;
      await this.updateFromStatus(status);
      if (Date.now() >= this.retryTariffsAt) await this.refreshTariffReadings();
    });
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
      // Revert the tile to the runtime's true mode so it cannot silently
      // display a mode the controller never adopted — but only if no newer
      // selection has started, so we don't clobber a later successful tap.
      if (requestSeq === this.modeSelectionSeq) {
        await this.updateMode(committedMode);
      }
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
    if (typeof mode !== 'string' || !mode.trim()) return;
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
    for (const { key, id, type } of STATUS_CAPABILITY_MAP) {
      const value = status[key];
      // Each write stands alone: one rejected capability must not leave the
      // rest, Manual action needed among them, showing an older status.
      try {
        if (!this.hasCapability(id)) continue;
        if ((key === 'capacityShortfall' && status.shortfallBudgetThresholdKw === null)
          || (key === 'limitReason' && status.powerLimitKw === null)) {
          await this.setCapabilityValue(id, null);
        } else if (shouldSetCapability(value, type)) {
          await this.setCapabilityValue(id, value);
        } else if (shouldClearCapability(status, id)) {
          // Unmeasured or inactive: the status omitted the figure on
          // purpose, so the capability is cleared — a null reads as "no value"
          // on the Insights chart, never as the last measured watts or the
          // last enabled limit.
          await this.setCapabilityValue(id, null);
        }
      } catch (error) {
        deviceLogger.error({
          event: 'pels_insights_update_status_capabilities_failed',
          capability: id,
          err: normalizeError(error),
        });
      }
    }
  }
}

export = PelsInsightsDevice;
