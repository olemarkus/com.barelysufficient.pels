import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import { createCapacitySettingsStore } from '../../lib/power/capacitySettingsStore';
import { PeakHoursTariffOwner } from '../../lib/power/peakHoursTariffOwner';
import { fetchPeakHoursTariffJson } from '../../lib/power/peakHoursTariffDirectory';
import { createHubMarketRead } from './hubMarketRead';

/** Bind Main's settings and tariff owners to the hub-market and public catalogue reads. */
export const createMainCapacityStore = (settings: SettingsPort, lastGood: () => CapacityScalarSettings) => (
  createCapacitySettingsStore(settings, MAIN_HOME_ID, lastGood, new PeakHoursTariffOwner(
    settings,
    { readHubMarket: createHubMarketRead(), fetchJson: fetchPeakHoursTariffJson },
  ))
);
