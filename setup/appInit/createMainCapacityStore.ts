import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { AppContext } from '../../lib/app/appContext';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import { createCapacitySettingsStore } from '../../lib/power/capacitySettingsStore';
import { PeakHoursTariffPolicy } from '../../lib/power/peakHoursTariffPolicy';
import { GridTariffOwner } from '../../lib/tariff/gridTariffOwner';
import { fetchGridTariffJson } from '../../lib/tariff/gridTariffDirectory';

export const createGridTariffOwner = (settings: SettingsPort) => new GridTariffOwner(settings, {
  fetchJson: fetchGridTariffJson,
});

/** Capacity policy consumes the same selected calendar as the price source. */
export const createMainCapacityStore = (
  app: Pick<AppContext, 'homey' | 'getCapacityScalars'>, tariff: GridTariffOwner,
) => createCapacitySettingsStore(
  app.homey.settings, MAIN_HOME_ID, () => app.getCapacityScalars(),
  new PeakHoursTariffPolicy(() => tariff.readSelected()),
);
