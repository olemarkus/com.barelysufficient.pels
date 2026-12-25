import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { AppContext } from '../../lib/app/appContext';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import { createCapacitySettingsStore, type CapacitySettingsStore } from '../../lib/power/capacitySettingsStore';
import { MainCapacity } from '../../lib/power/homeCapacity';
import type { MeterMonthlyPeak } from '../../lib/power/meterMonthlyPeak';
import type { NorwayCapacityChoice } from '../../lib/power/norwayCapacityChoice';
import { PeakHoursTariffPolicy } from '../../lib/power/peakHoursTariffPolicy';
import { GridTariffOwner } from '../../lib/tariff/gridTariffOwner';
import { fetchGridTariffJson } from '../../lib/tariff/gridTariffDirectory';

export const createGridTariffOwner = (settings: SettingsPort) => new GridTariffOwner(settings, {
  fetchJson: fetchGridTariffJson,
});

/**
 * Capacity policy consumes the same selected calendar as the price source. Its
 * last-good fallback is Main's installed scalars, read lazily from the owner
 * constructed beside it.
 */
export const createMainCapacityStore = (
  app: Pick<AppContext, 'homey' | 'capacity'>, tariff: GridTariffOwner,
) => createCapacitySettingsStore(
  app.homey.settings, MAIN_HOME_ID, () => app.capacity.scalars(),
  new PeakHoursTariffPolicy(() => tariff.readSelected()),
);

/**
 * Main's capacity owner over its settings store, its Norwegian monthly choice,
 * its tracker, the month peak its selected meter reports, and the app's time
 * zone. The meter peak is a read because the poll that fills it is built later.
 */
export const createMainCapacity = (
  app: Pick<AppContext, 'mainTracker' | 'getTimeZone'>,
  store: CapacitySettingsStore,
  norwayCapacityChoice: NorwayCapacityChoice,
  readMeterPeak: () => MeterMonthlyPeak | null,
): MainCapacity => new MainCapacity(
  store, norwayCapacityChoice, () => app.mainTracker.getState(), readMeterPeak, () => app.getTimeZone(),
);
