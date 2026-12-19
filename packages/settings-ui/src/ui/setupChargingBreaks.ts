import { chargingBreaksCard, readChargingBreaksFacts } from './chargingBreaksRecommendation.ts';
import { saveChargingBreaksEnabled } from './deviceDetail/evChargingSessionSmoothing.ts';
import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import { logSettingsError } from './logging.ts';
import { readRecommendationDismissals } from './recommendationDismissalOwner.ts';
import { trackSetupSave } from './setupJourneyState.ts';
import { state } from './state.ts';
import { showToastError } from './toast.ts';

/**
 * "Avoid charging breaks" on a managed charger's card in setup's device step,
 * on 15-minute prices: the saved state (an entry is on), shown where the
 * charger has an entry or its Charging card offers the switch. `null` where the
 * card does not show it.
 */
export const readSetupChargingBreaks = (device: SettingsUiDeviceListItem, managed: boolean): boolean | null => {
  const facts = readChargingBreaksFacts();
  if (!device.isEvCharger || !managed || facts?.quarterHourPrices !== true
    || !state.evChargingSessionSmoothingLoaded) return null;
  const saved = state.evChargingSessionSmoothingSettings[device.id] !== undefined;
  return saved || facts.smartTaskDeviceIds.has(device.id) ? saved : null;
};

// The Charging card's write. A failure is said and logged here; the card then shows what is stored.
const save = async (deviceId: string, enabled: boolean): Promise<void> => {
  try {
    await trackSetupSave(`charging-breaks:${deviceId}`, () => saveChargingBreaksEnabled(deviceId, enabled));
  } catch (error) {
    await logSettingsError('Failed to save Avoid charging breaks', error, 'setup devices');
    void showToastError(error, 'Failed to save Avoid charging breaks.');
  }
};

/** The owner flipped the card's switch. Off removes the entry and dismisses the recommendation. */
export const changeSetupChargingBreaks = (deviceId: string, enabled: boolean): Promise<void> => save(deviceId, enabled);

/**
 * The card's Managed by PELS switch turned a charger on and the write landed.
 * On 15-minute prices, a charger with no entry whose recommendation is not
 * dismissed avoids charging breaks. A fact not read yet saves nothing; the
 * recommendation offers it later.
 */
export const saveChargingBreaksWithManaged = async (deviceId: string): Promise<void> => {
  const device = state.latestDevices.find(({ id }) => id === deviceId);
  if (!device?.isEvCharger || state.managedMap[deviceId] !== true) return;
  if (readChargingBreaksFacts()?.quarterHourPrices !== true || !state.evChargingSessionSmoothingLoaded
    || state.evChargingSessionSmoothingSettings[deviceId] !== undefined) return;
  if (readRecommendationDismissals()?.read(chargingBreaksCard(deviceId)) !== 'active') return;
  await save(deviceId, true);
};
