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
import { readRecommendationDismissals } from './recommendationDismissalOwner.ts';
import { state } from './state.ts';

/**
 * "Avoid charging breaks" is a per-charger opt-in, off when a charger has no
 * entry. On 15-minute prices a cheapest-quarters plan splits a charge into
 * short runs, so a new charger's setup starts with it on and a managed charger
 * where it was never chosen is offered it here. Switching a saved opt-in off
 * dismisses the card, so it is not offered again. Nothing is offered on hourly
 * or flat prices, without prices, or on an unread fact.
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
// Mirrors the first two sentences of the Charging card's hint in public/index.html.
export const CHARGING_BREAKS_HINT = 'Charges in one go where possible. '
  + 'Each break can make the car heat its battery again.';

const chargingBreaksRecommendation = (
  device: Pick<SettingsUiDeviceListItem, 'id' | 'name'>,
): SetupRecommendation => ({
  id: `charging-breaks:${encodeURIComponent(device.id)}`,
  version: 1,
  category: 'recommendation',
  title: `Avoid charging breaks for ${formatDisplayDeviceName(device.name)}`,
  body: 'Charges in one go where possible. On 15-minute prices, each break can make the car heat its battery again.',
  actionLabel: 'Review device',
  target: { kind: 'device', deviceId: device.id, focus: 'charging-breaks' },
});

const dismissalFor = (deviceId: string): SetupRecommendation => chargingBreaksRecommendation({
  id: deviceId, name: state.latestDevices.find(({ id }) => id === deviceId)?.name ?? deviceId,
});

// Each opt-out on this page, in order, so setup can tell whether a charger was
// switched off after its card showed a choice without reading dismissals.
let optOutCount = 0;
const optOuts = new Map<string, number>();

/** A point to compare a later opt-out against. */
export const readChargingBreaksOptOutMark = (): number => optOutCount;

/** Whether this charger's saved opt-in was switched off after `mark`. */
export const chargingBreaksOptedOutSince = (deviceId: string, mark: number): boolean => (
  (optOuts.get(deviceId) ?? -1) >= mark
);

/**
 * The owner switched a saved opt-in off: dismiss its card so it is not offered
 * again. The owner waits for unread dismissals before writing. Rejects when the
 * dismissal did not land, so the opt-in stays.
 */
export const dismissChargingBreaksRecommendation = async (deviceId: string): Promise<void> => {
  const owner = readRecommendationDismissals();
  const card = dismissalFor(deviceId);
  if (owner) await owner.dismiss(card);
  if (owner?.read(card) !== 'dismissed') throw new Error('The choice could not be saved. Try again.');
  optOuts.set(deviceId, optOutCount);
  optOutCount += 1;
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

