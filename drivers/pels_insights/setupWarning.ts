import type Homey from 'homey';
import { insightsHostOf, type InsightsSetup } from '../../lib/app/insightsConfiguration';
import { getLogger } from '../../lib/logging/logger';
import { normalizeError } from '../../lib/utils/errorUtils';
import {
  BATTERY_CONTROL_DEVICES, DEVICE_HOME_ASSIGNMENTS, HOMES_CONFIG, HOMEY_ENERGY_METER_DEVICE_ID,
  MAIN_POWER_CONTROL_MODE, MANAGED_DEVICES, POWER_SOURCE, PRICE_SCHEME, SWEDEN_PRICE_AREA,
} from '../../lib/utils/settingsKeys';

const setupKeys = new Set<string>([
  BATTERY_CONTROL_DEVICES, DEVICE_HOME_ASSIGNMENTS, HOMES_CONFIG, HOMEY_ENERGY_METER_DEVICE_ID,
  MAIN_POWER_CONTROL_MODE, MANAGED_DEVICES, POWER_SOURCE, PRICE_SCHEME, SWEDEN_PRICE_AREA,
]);

const warnings = {
  no_devices: 'Choose devices for PELS in the app settings (More → Apps → PELS).',
  no_meter_reading: 'Waiting for the first power reading. Check the selected meter in PELS settings.',
  no_price_source: 'Choose a price source in PELS settings.',
};

type WarningDevice = Pick<Homey.Device, 'homey' | 'setWarning' | 'unsetWarning'>;

/** One writer for the SDK warning slot. A device can outlive an app restart,
 * so the first resolved read also clears a stale warning on a ready home. */
export class InsightsSetupWarning {
  private applied?: InsightsSetup;
  private refreshQueue = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly device: WarningDevice) {}

  start(): Promise<void> {
    // A home waiting for its first meter reading has no plan publications.
    // Inventory and tracker hydration may also finish after device startup.
    this.timer = setInterval(() => { void this.refresh(); }, 30_000);
    this.timer.unref();
    return this.refresh();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  settingChanged(key: string): void {
    if (setupKeys.has(key)) void this.refresh();
  }

  refresh(): Promise<void> {
    this.refreshQueue = this.refreshQueue.then(async () => {
      if (!this.timer) return;
      const setup = insightsHostOf(this.device.homey.app)?.readInsightsSetup();
      if (!setup || setup === 'unknown' || setup === this.applied) return;
      if (setup === 'ready') await this.device.unsetWarning();
      else await this.device.setWarning(warnings[setup]);
      this.applied = setup;
    }).catch((error: unknown) => {
      getLogger('driver/pels-insights').error({
        event: 'pels_insights_setup_warning_failed', err: normalizeError(error),
      });
    });
    return this.refreshQueue;
  }
}
