import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import { chargingBreaksRecommendation, readChargingBreaksFacts } from './chargingBreaksRecommendation.ts';
import { saveChargingBreaksEnabled } from './deviceDetail/evChargingSessionSmoothing.ts';
import { dismissSetupRecommendation } from './recommendations.ts';
import { state } from './state.ts';

/**
 * "Avoid charging breaks" on a charger's card in setup's device step, on
 * 15-minute prices. A charger not yet managed starts with it on, as a choice
 * shown before anything is saved: turning on Managed by PELS saves it with the
 * Charging card's own write, and a charger switched off saves nothing. Once the
 * charger is managed the switch shows its saved state and saves on change.
 */
export type SetupChargingBreaks = {
  selected: boolean;
  /** Not saved yet: turning on Managed by PELS saves it. */
  savedWithManaged: boolean;
};

// Chargers the owner switched off before managing them; the rest start on.
const switchedOff = new Set<string>();

export const readSetupChargingBreaks = (device: SettingsUiDeviceListItem): SetupChargingBreaks | null => {
  const facts = readChargingBreaksFacts();
  if (!device.isEvCharger || facts === null || !facts.quarterHourPrices
    || !state.evChargingSessionSmoothingLoaded) return null;
  const saved = state.evChargingSessionSmoothingSettings[device.id] !== undefined;
  if (state.managedMap[device.id] === true) {
    // The Charging card's own rule for showing the switch.
    return saved || facts.smartTaskDeviceIds.has(device.id) ? { selected: saved, savedWithManaged: false } : null;
  }
  // A charger that already has an entry keeps it; only a new choice starts on.
  if (saved) return null;
  return { selected: !switchedOff.has(device.id), savedWithManaged: true };
};

/** The owner flipped the switch: a managed charger saves now, a new one waits for Managed by PELS. */
export const changeSetupChargingBreaks = async (deviceId: string, selected: boolean): Promise<void> => {
  if (state.managedMap[deviceId] === true) {
    await saveChargingBreaksEnabled(deviceId, selected);
    return;
  }
  if (selected) switchedOff.delete(deviceId);
  else switchedOff.add(deviceId);
};

/**
 * The charger is now managed: save the choice its card showed. Switched off,
 * nothing is saved and its recommendation is dismissed, so the owner who chose
 * off here is not asked again.
 */
export const saveSetupChargingBreaksWithManaged = async (
  device: SettingsUiDeviceListItem,
  shown: SetupChargingBreaks | null,
): Promise<void> => {
  if (!shown?.savedWithManaged || state.managedMap[device.id] !== true) return;
  switchedOff.delete(device.id);
  if (shown.selected) await saveChargingBreaksEnabled(device.id, true);
  else await dismissSetupRecommendation(chargingBreaksRecommendation(device));
};
