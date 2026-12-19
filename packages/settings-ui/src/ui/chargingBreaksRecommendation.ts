import type { SettingsUiSmartTaskDevicesResponse } from '../../../contracts/src/smartTaskEdit.ts';
import { SETTINGS_UI_SMART_TASK_DEVICES_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import type {
  EvChargingSessionSmoothingSettings,
} from '../../../shared-domain/src/settings/evChargingSessionSmoothing.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { callApi } from './homey.ts';
import { logSettingsError } from './logging.ts';
import { getPricesReadModel } from './prices.ts';
import { readQuarterHourPriced } from './priceTimelineRead.ts';
import type { SetupRecommendation } from './recommendationsModel.ts';
import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import { state } from './state.ts';

/**
 * "Avoid charging breaks" is a per-charger opt-in, off when a charger has no
 * entry. On 15-minute prices a cheapest-quarters plan splits a charge into
 * short runs, so a new charger's setup starts with it on and an existing
 * charger without an entry is offered it here. Nothing is offered on hourly or
 * flat prices, without prices, or on an unread fact.
 */
export type ChargingBreaksFacts = {
  quarterHourPrices: boolean;
  /** Chargers whose Charging card offers the switch: the Smart task devices. */
  smartTaskDeviceIds: ReadonlySet<string>;
};

type FactsRead =
  | { state: 'loading' | 'unavailable' }
  | { state: 'resolved'; facts: ChargingBreaksFacts };

/** Dispatched when the facts change, so setup's charger cards redraw. */
export const CHARGING_BREAKS_FACTS_UPDATED = 'charging-breaks-facts-updated';

let read: FactsRead = { state: 'loading' };
let readGeneration = 0;

export const readChargingBreaksStatus = (): FactsRead['state'] => read.state;

/** The facts, once both reads succeeded; a failed read keeps the last accepted facts. */
export const readChargingBreaksFacts = (): ChargingBreaksFacts | null => (
  read.state === 'resolved' ? read.facts : null
);

export const loadChargingBreaksFacts = async (): Promise<void> => {
  const generation = ++readGeneration;
  try {
    const [prices, devices] = await Promise.all([
      getPricesReadModel(),
      callApi<SettingsUiSmartTaskDevicesResponse>('GET', SETTINGS_UI_SMART_TASK_DEVICES_PATH),
    ]);
    if (generation !== readGeneration) return;
    const quarterHourPrices = readQuarterHourPriced(prices.priceTimeline);
    if (quarterHourPrices === null || devices.state !== 'ready') {
      if (read.state !== 'resolved') read = { state: 'unavailable' };
      return;
    }
    const ids = devices.devices.map(({ deviceId }) => deviceId);
    const previous = read.state === 'resolved' ? read.facts : null;
    const changed = previous?.quarterHourPrices !== quarterHourPrices
      || previous.smartTaskDeviceIds.size !== ids.length || ids.some((id) => !previous.smartTaskDeviceIds.has(id));
    read = { state: 'resolved', facts: { quarterHourPrices, smartTaskDeviceIds: new Set(ids) } };
    if (changed) document.dispatchEvent(new Event(CHARGING_BREAKS_FACTS_UPDATED));
  } catch (error) {
    if (generation !== readGeneration) return;
    if (read.state !== 'resolved') read = { state: 'unavailable' };
    await logSettingsError('Failed to read prices and Smart task chargers for suggestions', error,
      'setup recommendations');
  }
};

export const CHARGING_BREAKS_LABEL = 'Avoid charging breaks';
export const CHARGING_BREAKS_HINT = 'Charges in one go where possible. '
  + 'Each break can make the car heat its battery again.';

/** A charger's card; setup dismisses it when the owner turns the switch off there. */
export const chargingBreaksRecommendation = (device: SettingsUiDeviceListItem): SetupRecommendation => ({
  id: `charging-breaks:${encodeURIComponent(device.id)}`,
  version: 1,
  category: 'recommendation',
  title: `Avoid charging breaks for ${formatDisplayDeviceName(device.name)}`,
  body: 'Charges in one go where possible instead of in many short sessions on 15-minute prices.',
  actionLabel: 'Review device',
  target: { kind: 'device', deviceId: device.id, focus: 'charging-breaks' },
});

/** One card per managed charger the Charging card offers the switch on, while it has no entry. */
export const resolveChargingBreaksRecommendations = (
  devices: readonly SettingsUiDeviceListItem[],
  managedMap: Readonly<Record<string, boolean>>,
  settings: EvChargingSessionSmoothingSettings,
  facts: ChargingBreaksFacts,
): SetupRecommendation[] => {
  if (!facts.quarterHourPrices) return [];
  return devices
    .filter((device) => device.isEvCharger && managedMap[device.id] === true
      && facts.smartTaskDeviceIds.has(device.id) && settings[device.id] === undefined)
    .map(chargingBreaksRecommendation);
};

export const readChargingBreaksRecommendations = (
  devices: readonly SettingsUiDeviceListItem[],
): SetupRecommendation[] => {
  const facts = readChargingBreaksFacts();
  if (facts === null || !state.evChargingSessionSmoothingLoaded) return [];
  return resolveChargingBreaksRecommendations(
    devices, state.managedMap, state.evChargingSessionSmoothingSettings, facts,
  );
};

