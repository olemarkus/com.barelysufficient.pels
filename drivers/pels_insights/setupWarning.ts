import type Homey from 'homey';
import {
  insightsHostOf, type InsightsGroup, type InsightsHost, type InsightsSetup,
} from '../../lib/app/insightsConfiguration';
import { getLogger } from '../../lib/logging/logger';
import { normalizeError } from '../../lib/utils/errorUtils';
import {
  BATTERY_CONTROL_DEVICES, CAPACITY_ENABLED, CAPACITY_PERIOD_MINUTES, CAPACITY_TARIFF, DAILY_BUDGET_ENABLED,
  DEVICE_HOME_ASSIGNMENTS, EXPORT_PRICE_ENABLED, GRID_IMPORT_ENABLED, GRID_IMPORT_LIMIT_KW, HOMES_CONFIG,
  HOMEY_ENERGY_METER_DEVICE_ID, MAIN_FUSE_AMPS, MAIN_FUSE_SUPPLY, MAIN_POWER_CONTROL_MODE, MANAGED_DEVICES,
  POWER_SOURCE, PRICE_OPTIMIZATION_SETTINGS, PRICE_SCHEME, SWEDEN_PRICE_AREA, SWEDEN_TARIFF,
} from '../../lib/utils/settingsKeys';
import { readPowerSourceChoice } from '../../setup/powerSourceChoice';
import type { PowerSourceSettingsPort } from '../../setup/powerSourceEvidence';
import { METER_FAILED, needsMeterStep } from './meter';
import { groupIds, groupTitles, readingGroups, SUGGESTIONS } from './readings';

const setupKeys = new Set<string>([
  BATTERY_CONTROL_DEVICES, CAPACITY_ENABLED, CAPACITY_PERIOD_MINUTES, CAPACITY_TARIFF, DAILY_BUDGET_ENABLED,
  DEVICE_HOME_ASSIGNMENTS, EXPORT_PRICE_ENABLED, GRID_IMPORT_ENABLED, GRID_IMPORT_LIMIT_KW, HOMES_CONFIG,
  HOMEY_ENERGY_METER_DEVICE_ID, MAIN_FUSE_AMPS, MAIN_FUSE_SUPPLY, MAIN_POWER_CONTROL_MODE, MANAGED_DEVICES,
  POWER_SOURCE, PRICE_OPTIMIZATION_SETTINGS, PRICE_SCHEME, SWEDEN_PRICE_AREA, SWEDEN_TARIFF,
]);

type WarningDevice = Pick<Homey.Device,
  'getCapabilities' | 'getStoreValue' | 'unsetStoreValue' | 'setWarning' | 'unsetWarning'
> & { readonly homey: { readonly app?: unknown; readonly settings: PowerSourceSettingsPort } };

function supersedesMeterFailure(device: WarningDevice, key: string): boolean {
  if (key !== POWER_SOURCE && key !== HOMEY_ENERGY_METER_DEVICE_ID) return false;
  // A meter ID is written before the source. Its event alone cannot confirm
  // that a switch to Homey Energy succeeded.
  const source = readPowerSourceChoice(device.homey.settings);
  return source.state === 'chosen' && (key === POWER_SOURCE || source.value === 'homey_energy')
    && device.getStoreValue(METER_FAILED) === true;
}

function setupMessage(setup: InsightsSetup, meterFailed: boolean, noMeterChosen: boolean): string | undefined {
  if (setup === 'no_price_source') return 'Choose a price source in PELS settings.';
  if (meterFailed) return 'PELS could not save the selected meter. Repair this device to choose a meter.';
  // A meter is optional: only a home that chose a meter or a Flow waits for its reading.
  if (setup === 'no_meter_reading' && !noMeterChosen) {
    return 'Waiting for the first power reading. Check the selected meter in PELS settings.';
  }
  return undefined;
}

function repairCandidates(device: WarningDevice): InsightsGroup[] {
  // A legacy device has no record of which groups the user already considered.
  const seen: unknown = device.getStoreValue(SUGGESTIONS);
  if (!Array.isArray(seen) || !seen.includes('modeDevices')
    || seen.some((id: unknown) => !groupIds.some((group) => group === id))) return [];
  const installed = device.getCapabilities();
  return groupIds.filter((id) => !seen.includes(id) && !readingGroups[id].some((cap) => installed.includes(cap)));
}

/** One writer for the SDK warning slot. A device can outlive an app restart,
 * so the first resolved read also clears a stale warning on a ready home. */
export class InsightsSetupWarning {
  private applied?: string | null;
  private suggestion?: InsightsGroup | null;
  private refreshQueue = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  // `stopped` is final: a device torn down while it was still starting never polls.
  private lifecycle: 'idle' | 'running' | 'stopped' = 'idle';

  constructor(private readonly device: WarningDevice) {}

  start(): Promise<void> {
    if (this.lifecycle !== 'idle') return this.refreshQueue;
    this.lifecycle = 'running';
    // A home waiting for its first meter reading has no plan publications.
    // Inventory, tariff and tracker hydration may also finish after device startup.
    this.timer = setInterval(() => { void this.recheck(); }, 30_000);
    this.timer.unref();
    return this.recheck();
  }

  stop(): void {
    this.lifecycle = 'stopped';
    clearInterval(this.timer);
    this.timer = undefined;
  }

  settingChanged(key: string): void {
    if (this.lifecycle !== 'running' || !setupKeys.has(key)) return;
    // The old meter can still be working after a failed change. Only a
    // subsequent source selection supersedes that failure in PELS settings.
    void this.enqueue(true, supersedesMeterFailure(this.device, key));
  }

  /** Plan publications only need to wake up a home waiting for setup. */
  refresh(): Promise<void> {
    return this.enqueue(false);
  }

  /** Refresh the recommendation after pairing, Repair or a settings change. */
  recheck(): Promise<void> {
    return this.enqueue(true);
  }

  private enqueue(checkGroups: boolean, clearMeterFailure = false): Promise<void> {
    this.refreshQueue = this.refreshQueue.then(async () => {
      if (this.lifecycle !== 'running') return;
      if (clearMeterFailure && this.device.getStoreValue(METER_FAILED) === true) {
        await this.device.unsetStoreValue(METER_FAILED);
        if (this.lifecycle !== 'running') return;
      }
      const message = await this.message(checkGroups);
      if (this.lifecycle !== 'running' || message === undefined || message === this.applied) return;
      if (message === null) await this.device.unsetWarning();
      else await this.device.setWarning(message);
      this.applied = message;
    }).catch((error: unknown) => {
      getLogger('driver/pels-insights').error({
        event: 'pels_insights_setup_warning_failed', err: normalizeError(error),
      });
    });
    return this.refreshQueue;
  }

  private async message(checkGroups: boolean): Promise<string | null | undefined> {
    const host = insightsHostOf(this.device.homey.app);
    const setup = host?.readInsightsSetup() ?? 'unknown';
    const action = setupMessage(
      setup, this.device.getStoreValue(METER_FAILED) === true, needsMeterStep(this.device.homey),
    );
    if (action) {
      this.suggestion = undefined;
      return action;
    }
    if (!host || setup === 'unknown') return undefined;
    if (checkGroups || this.suggestion === undefined) {
      // If the first read fails, retry on the next settings change or timer.
      // Keep later plan publications on the cached path.
      this.suggestion ??= null;
      this.suggestion = await this.readSuggestion(host);
    }
    if (!this.suggestion) return null;
    if (this.suggestion === 'dailyBudget') return 'Daily budget is on. Repair this device to add its readings.';
    return `Repair this device to add ${groupTitles[this.suggestion]} readings.`;
  }

  private async readSuggestion(host: InsightsHost): Promise<InsightsGroup | null> {
    const candidates = repairCandidates(this.device);
    if (!candidates.length) return null;
    const { groups } = await host.readInsightsConfiguration('suggestions');
    return candidates.find((id) => groups[id].state === 'selected'
      || (id === this.suggestion && groups[id].state === 'unknown')) ?? null;
  }
}
