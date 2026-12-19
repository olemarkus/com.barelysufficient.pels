import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import {
  chargingBreaksOptedOutSince, readChargingBreaksFacts, readChargingBreaksOptOutMark, type ChargingBreaksFacts,
} from './chargingBreaksRecommendation.ts';
import { saveChargingBreaksEnabled } from './deviceDetail/evChargingSessionSmoothing.ts';
import { setupSavePending, trackSetupSave } from './setupJourneyState.ts';
import { state } from './state.ts';
import { showToastError } from './toast.ts';

/**
 * "Avoid charging breaks" on a charger's card in setup's device step, on
 * 15-minute prices. A charger not yet managed starts with it on, as a choice
 * shown before anything is saved: once the charger is managed, by its card or
 * any other path, that choice is saved with the Charging card's own write. A
 * charger switched off saves nothing, so Setup & recommendations can still
 * offer it. A charger with a saved entry, managed or not, shows it and saves
 * on change.
 */
export type SetupChargingBreaks = {
  selected: boolean;
  /** Not saved yet: turning on Managed by PELS saves it. */
  savedWithManaged: boolean;
};

// What the owner chose on a card before the charger was managed. It lasts the
// browser tab, so a reload in the middle of setup keeps a declined choice.
const DRAFTS_KEY = 'pels.setupChargingBreaksDrafts';
let drafts: Map<string, boolean> | null = null;

const readDrafts = (): Map<string, boolean> => {
  if (drafts) return drafts;
  drafts = new Map();
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(DRAFTS_KEY) ?? '{}');
    if (raw && typeof raw === 'object') {
      for (const [id, value] of Object.entries(raw)) if (typeof value === 'boolean') drafts.set(id, value);
    }
  } catch {
    // sessionStorage may be unavailable inside the Homey iframe; keep the choice for this page.
  }
  return drafts;
};

const writeDrafts = (): void => {
  try {
    window.sessionStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(readDrafts())));
  } catch {
    // As above: the in-page choice still holds.
  }
};

// The unsaved choice each charger's card shows now, with the opt-out mark then:
// an opt-out since means the owner switched it off elsewhere after managing the
// charger. `saving` while the shown choice is being saved for a managed charger.
type ShownChoice = { selected: boolean; mark: number; saving: boolean };
const shown = new Map<string, ShownChoice>();

const readUnmanagedChoice = (
  device: SettingsUiDeviceListItem,
  canManage: boolean,
  facts: ChargingBreaksFacts,
): SetupChargingBreaks | null => {
  if (!facts.quarterHourPrices) return null;
  if (state.evChargingSessionSmoothingSettings[device.id] !== undefined) {
    return { selected: true, savedWithManaged: false };
  }
  // Only a charger its card can manage gets a choice that Managed by PELS saves.
  if (!canManage) return null;
  const selected = readDrafts().get(device.id) ?? true;
  shown.set(device.id, { selected, mark: readChargingBreaksOptOutMark(), saving: false });
  return { selected, savedWithManaged: true };
};

export const readSetupChargingBreaks = (
  device: SettingsUiDeviceListItem,
  canManage: boolean,
): SetupChargingBreaks | null => {
  const facts = readChargingBreaksFacts();
  if (!device.isEvCharger || facts === null || !state.evChargingSessionSmoothingLoaded) return null;
  if (state.managedMap[device.id] !== true) {
    // A card that stops offering the unsaved choice no longer holds it.
    shown.delete(device.id);
    return readUnmanagedChoice(device, canManage, facts);
  }
  const saved = state.evChargingSessionSmoothingSettings[device.id] !== undefined;
  // Until the shown choice is saved, or Managed by PELS has landed, the card keeps showing it.
  const pending = shown.get(device.id);
  if (!saved && pending) return { selected: pending.selected, savedWithManaged: false };
  // The Charging card's own rule for showing the switch.
  if (!facts.quarterHourPrices || (!saved && !facts.smartTaskDeviceIds.has(device.id))) return null;
  return { selected: saved, savedWithManaged: false };
};

/**
 * The owner flipped the switch: a saved entry changes now, a new choice waits
 * for Managed by PELS, also while that write is still landing.
 */
export const changeSetupChargingBreaks = async (deviceId: string, selected: boolean): Promise<void> => {
  const managed = state.managedMap[deviceId] === true;
  const saved = state.evChargingSessionSmoothingSettings[deviceId] !== undefined;
  const unsaved = shown.get(deviceId);
  const held = unsaved !== undefined && !unsaved.saving && !saved;
  if (!managed || held) {
    readDrafts().set(deviceId, selected);
    writeDrafts();
    if (held) unsaved.selected = selected;
  }
  if (managed && held) return;
  if (managed || saved) {
    await saveChargingBreaksEnabled(deviceId, selected);
  }
};

// Save the choice a card showed for each charger that has since become managed;
// switched off, nothing is saved. `null` when there is nothing to save.
const saveShownChoices = (onlyDeviceId?: string): Promise<void> | null => {
  const saves: Promise<void>[] = [];
  for (const [deviceId, choice] of shown) {
    if (choice.saving || (onlyDeviceId !== undefined && deviceId !== onlyDeviceId)) continue;
    // A charger still not managed gets its entry back when its card shows the choice again.
    if (state.managedMap[deviceId] !== true) {
      shown.delete(deviceId);
      continue;
    }
    if (readDrafts().delete(deviceId)) writeDrafts();
    if (!choice.selected || chargingBreaksOptedOutSince(deviceId, choice.mark)
      || state.evChargingSessionSmoothingSettings[deviceId] !== undefined) {
      shown.delete(deviceId);
      continue;
    }
    choice.saving = true;
    saves.push(saveChargingBreaksEnabled(deviceId, true).finally(() => { shown.delete(deviceId); }));
  }
  return saves.length > 0 ? Promise.all(saves).then(() => undefined) : null;
};

/**
 * A charger managed from another path, such as its device page, keeps the
 * choice its setup card showed. Managed by PELS on a card flips the map before
 * its write lands, so nothing is saved while a setup save is pending.
 * `onSaved` redraws the cards once a save settled.
 */
export const settleSetupChargingBreaks = (onSaved: () => void): void => {
  if (setupSavePending()) return;
  const save = saveShownChoices();
  if (!save) return;
  void trackSetupSave('charging-breaks', () => save)
    .catch((error) => showToastError(error, 'Failed to save charging session settings.'))
    .finally(onSaved);
};

/** Managed by PELS on a setup card: once it stuck, the card's choice is saved. */
export const setManagedWithChargingBreaks = async (
  deviceId: string,
  managed: boolean,
  setManaged: (managed: boolean) => Promise<void>,
): Promise<void> => {
  await setManaged(managed);
  // Only this charger: another card's Managed write may still be pending.
  if (state.managedMap[deviceId] === true) await saveShownChoices(deviceId);
};
