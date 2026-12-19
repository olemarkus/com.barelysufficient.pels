import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import type { SetupDeviceChoices } from './views/SetupJourney.tsx';
import { readChargingBreaksFacts } from './chargingBreaksRecommendation.ts';
import { readChargingBreaksDraft, writeChargingBreaksDraft } from './chargingBreaksDrafts.ts';
import { saveChargingBreaksEnabled } from './deviceDetail/evChargingSessionSmoothing.ts';
import { state } from './state.ts';

/**
 * "Avoid charging breaks" on a charger's card in setup's device step, on
 * 15-minute prices. A charger not yet managed that its card can manage starts
 * with it on, as a choice held in `chargingBreaksDrafts.ts`; the managed
 * opt-in saves it once Managed by PELS is on. Switched off, nothing is saved, so
 * Setup & recommendations can still offer it. A charger with a saved entry,
 * managed or not, shows it and saves on change.
 */
export type SetupChargingBreaks = {
  selected: boolean;
  /** Not saved yet: turning on Managed by PELS saves an on choice. */
  savedWithManaged: boolean;
};

export const readSetupChargingBreaks = (
  device: SettingsUiDeviceListItem,
  canManage: boolean,
): SetupChargingBreaks | null => {
  const facts = readChargingBreaksFacts();
  if (!device.isEvCharger || facts === null || !facts.quarterHourPrices
    || !state.evChargingSessionSmoothingLoaded) return null;
  const saved = state.evChargingSessionSmoothingSettings[device.id] !== undefined;
  if (saved) return { selected: true, savedWithManaged: false };
  const draft = readChargingBreaksDraft(device.id);
  if (state.managedMap[device.id] === true) {
    // An on choice shows until the managed opt-in has saved it, so the switch does not flicker.
    if (draft === true) return { selected: true, savedWithManaged: false };
    // The Charging card's own rule for showing the switch.
    return facts.smartTaskDeviceIds.has(device.id) ? { selected: false, savedWithManaged: false } : null;
  }
  // Only a charger its card can manage gets a choice that Managed by PELS saves.
  if (!canManage) return null;
  return { selected: draft ?? true, savedWithManaged: true };
};

/**
 * The device step drew its cards: hold each choice not saved yet, so Managed
 * by PELS from any path saves what the card showed.
 */
export const holdSetupChargingBreaks = (choices: SetupDeviceChoices): void => {
  if (choices.state !== 'ready') return;
  for (const { id, chargingBreaks } of choices.devices) {
    if (chargingBreaks?.savedWithManaged && readChargingBreaksDraft(id) === undefined) {
      writeChargingBreaksDraft(id, chargingBreaks.selected);
    }
  }
};

/**
 * The owner flipped the switch: a saved entry or a managed charger changes now,
 * a new choice waits for Managed by PELS. Off is remembered either way, so
 * turning Managed off and on again keeps it off.
 */
export const changeSetupChargingBreaks = async (deviceId: string, selected: boolean): Promise<void> => {
  const managed = state.managedMap[deviceId] === true;
  if (managed || state.evChargingSessionSmoothingSettings[deviceId] !== undefined) {
    await saveChargingBreaksEnabled(deviceId, selected);
  }
  // Only a change that stuck reaches here.
  if (!selected || !managed) writeChargingBreaksDraft(deviceId, selected);
};
