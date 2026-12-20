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
import { readRecommendationDismissals, type DismissibleRecommendation } from './recommendationDismissalOwner.ts';
import { state } from './state.ts';

/**
 * "Avoid charging breaks" is a per-charger opt-in, off when a charger has no
 * entry. On 15-minute prices a cheapest-quarters plan splits a charge into
 * short runs, so turning Managed by PELS on in setup saves it on
 * (`setupChargingBreaks.ts`), and a managed charger where it was never chosen
 * is offered it here. Switching a saved opt-in off dismisses the card, so
 * neither offers it again. Nothing is offered on hourly or flat prices, without
 * prices, or on an unread fact.
 */
export type ChargingBreaksFacts = {
  quarterHourPrices: boolean;
  /** Chargers whose Charging card offers the switch: the Smart task devices. */
  smartTaskDeviceIds: ReadonlySet<string>;
};

// An unavailable read says whether the prices it did read are 15-minute ones,
// so an unrelated failure on hourly prices does not hold the card's page back.
type FactsRead =
  | { state: 'loading' }
  | { state: 'unavailable'; quarterHourPrices: boolean | null }
  | { state: 'resolved'; facts: ChargingBreaksFacts };

/** Dispatched when the facts change, so setup's charger cards redraw. */
export const CHARGING_BREAKS_FACTS_UPDATED = 'charging-breaks-facts-updated';

let read: FactsRead = { state: 'loading' };
let readGeneration = 0;

/**
 * Whether the card's facts are known for the Recommendations page. A read
 * that failed only matters on 15-minute prices; on hourly or unreadable
 * prices nothing would be offered anyway.
 */
export const readChargingBreaksStatus = (): 'loading' | 'resolved' | 'unavailable' => {
  if (read.state !== 'unavailable') return read.state;
  return read.quarterHourPrices === true ? 'unavailable' : 'resolved';
};

/** The facts, once both reads succeeded; a failed read keeps the last accepted facts. */
export const readChargingBreaksFacts = (): ChargingBreaksFacts | null => (
  read.state === 'resolved' ? read.facts : null
);

const accept = (facts: ChargingBreaksFacts): void => {
  const previous = read.state === 'resolved' ? read.facts : null;
  const ids = [...facts.smartTaskDeviceIds];
  const changed = previous?.quarterHourPrices !== facts.quarterHourPrices
    || previous.smartTaskDeviceIds.size !== ids.length || ids.some((id) => !previous.smartTaskDeviceIds.has(id));
  read = { state: 'resolved', facts };
  if (changed) document.dispatchEvent(new Event(CHARGING_BREAKS_FACTS_UPDATED));
};

export const loadChargingBreaksFacts = async (): Promise<void> => {
  const generation = ++readGeneration;
  const [prices, devices] = await Promise.allSettled([
    getPricesReadModel(),
    callApi<SettingsUiSmartTaskDevicesResponse>('GET', SETTINGS_UI_SMART_TASK_DEVICES_PATH),
  ]);
  if (generation !== readGeneration) return;
  const quarterHourPrices = prices.status === 'fulfilled' ? readQuarterHourPriced(prices.value.priceTimeline) : null;
  const ready = devices.status === 'fulfilled' && devices.value.state === 'ready' ? devices.value : null;
  if (quarterHourPrices === false) {
    // Nothing is offered on hourly or flat prices, whatever the Smart task chargers are.
    accept({ quarterHourPrices, smartTaskDeviceIds: new Set(ready?.devices.map(({ deviceId }) => deviceId)) });
  } else if (quarterHourPrices === true && ready) {
    accept({ quarterHourPrices, smartTaskDeviceIds: new Set(ready.devices.map(({ deviceId }) => deviceId)) });
  } else if (read.state !== 'resolved') {
    read = { state: 'unavailable', quarterHourPrices };
  }
  const failure = [prices, devices].find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') {
    await logSettingsError('Failed to read prices and Smart task chargers for suggestions', failure.reason,
      'setup recommendations');
  }
};

export const CHARGING_BREAKS_LABEL = 'Avoid charging breaks';
// Mirrors the first two sentences of the Charging card's hint in public/index.html.
export const CHARGING_BREAKS_HINT = 'Charges in one go when that costs little extra. '
  + 'Each break can make the car heat its battery again.';

/** The card a charger's dismissal is stored under. */
export const chargingBreaksCard = (deviceId: string): DismissibleRecommendation => ({
  id: `charging-breaks:${encodeURIComponent(deviceId)}`,
  version: 1,
});

const chargingBreaksRecommendation = (
  device: Pick<SettingsUiDeviceListItem, 'id' | 'name'>,
): SetupRecommendation => ({
  ...chargingBreaksCard(device.id),
  category: 'recommendation',
  title: `Avoid charging breaks for ${formatDisplayDeviceName(device.name)}`,
  body: 'Charges in one go when that costs little extra. '
    + 'On 15‑minute prices, each break can make the car heat its battery again.',
  actionLabel: 'Review device',
  target: { kind: 'device', deviceId: device.id, focus: 'charging-breaks' },
});

/**
 * The owner switched a saved opt-in off: dismiss its card so it is not offered
 * again. The setting is already off; the dismissal owner tells the owner when
 * the dismissal cannot be saved. Resolves whether the card is dismissed.
 */
export const dismissChargingBreaksRecommendation = async (deviceId: string): Promise<boolean> => {
  // Boot registers the owner before any switch is wired.
  const owner = readRecommendationDismissals();
  const card = chargingBreaksCard(deviceId);
  await owner?.dismiss(card);
  return owner?.read(card) === 'dismissed';
};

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

