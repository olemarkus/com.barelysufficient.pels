import { createSelectOption } from './advanced.ts';
import {
  settingsHomeyEnergyMeterField,
  settingsHomeyEnergyMeterHint,
  settingsHomeyEnergyMeterRetry,
  settingsHomeyEnergyMeterSelect,
} from './dom.ts';
import { applySettingsPatch, callApi } from './homey.ts';
import { logSettingsError } from './logging.ts';
import { ERROR_DURATION_MS, showToast, showToastError } from './toast.ts';
import { getHomeScope, subscribeToHomeScope } from './homeScope.ts';
import { hasReceivedSetupPower } from './setupPathFacts.ts';
import { currentSetupJourney } from './setupJourneyState.ts';
import { state } from './state.ts';
import {
  HOMEY_ENERGY_METER_DEVICE_ID, MAIN_HOME_ID, POWER_SOURCE,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import { HOMEY_ENERGY_METERS_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { type HomeyEnergyMeterEntry } from '../../../contracts/src/settingsUi/power.ts';
import {
  SETTINGS_UI_HOMES_SAVE_PATH,
  type SettingsUiHomesSaveRefusal,
  type SettingsUiHomesSaveResponse,
} from '../../../contracts/src/settingsUiHomes.ts';
import {
  composeDraftErrorLine,
  HOMES_MAIN_METER_SAVE_DEGRADED,
} from './homesManagementCopy.ts';
import {
  WHOLE_HOME_METER_HINT,
  WHOLE_HOME_METER_LOAD_FAILED,
  WHOLE_HOME_METER_SELECTED_OPTION,
  WHOLE_HOME_METER_UNAVAILABLE_OPTION,
  WHOLE_HOME_METER_LOADING_OPTION,
  WHOLE_HOME_METER_NONE_FOUND_HINT,
  WHOLE_HOME_METER_NONE_FOUND_OPTION,
  WHOLE_HOME_METER_ORPHAN_OPTION,
  WHOLE_HOME_METER_PLACEHOLDER_OPTION,
  WHOLE_HOME_METER_SAVE_FAILED,
  WHOLE_HOME_METER_SAVED,
} from './homeAreaConfigRulesCopy.ts';

export const WHOLE_HOME_METER_CHANGED = 'pels:whole-home-meter-changed';

export type MeterSelectEntry = { value: string; label: string };

/**
 * The meters come straight from the Homey Energy live report (via
 * `/homey_energy_meters`) — the same seam a selection is read against — so
 * every option is a meter PELS can actually read. No capability/class filter:
 * that was a proxy over the full device list that could drop a readable meter
 * (the "only Automatic" bug) or offer an unreadable one. Sorted by name. A
 * previously saved selection absent from the current report is preserved via
 * the buildMeterSelectEntries passthrough, not this list.
 */
export const toMeterDeviceOptions = (meters: HomeyEnergyMeterEntry[]): MeterSelectEntry[] => (
  meters
    .map((meter) => ({ value: meter.id, label: meter.name }))
    .sort((a, b) => a.label.localeCompare(b.label))
);

/**
 * The non-empty placeholder sentinel for "no meter chosen yet". md-filled-select
 * renders an empty closed field for `value=""`, and PELS field labels sit
 * outside the control, so a blank state needs a real option (same discipline
 * as `GRID_COMPANY_NONE` in ElectricityPricesView). The sentinel never leaves
 * this module: picking it is not a choice, and it renders only while nothing
 * is chosen — once a meter is saved there is no un-choose operation.
 */
export const METER_NOT_CHOSEN_VALUE = '__pels_no_meter__';

/**
 * The report meters, led by a placeholder only while no meter is chosen yet.
 * A saved id absent from the current report gets an explicit entry so the
 * selection stays visibly configured instead of silently reading as broken.
 * "Not found" is only claimed once the list has actually loaded — before that
 * the entry reads as loading, so a saved meter never flashes as broken on
 * panel open. The label carries the consequence, not the raw device id — only
 * one such entry can exist, so the id disambiguates nothing (it stays
 * available on the option value and in the persisted setting). A meter merely
 * silent this poll re-appears by name on a later fetch once the report lists it.
 */
export const buildMeterSelectEntries = (
  options: MeterSelectEntry[],
  selectedId: string | null,
  devicesLoaded: boolean,
): MeterSelectEntry[] => {
  if (selectedId === null) {
    return [{
      value: METER_NOT_CHOSEN_VALUE,
      label: devicesLoaded && options.length === 0
        ? WHOLE_HOME_METER_NONE_FOUND_OPTION
        : WHOLE_HOME_METER_PLACEHOLDER_OPTION,
    }, ...options];
  }
  const entries = [...options];
  if (!options.some((option) => option.value === selectedId)) {
    entries.push({
      value: selectedId,
      label: devicesLoaded ? WHOLE_HOME_METER_ORPHAN_OPTION : WHOLE_HOME_METER_LOADING_OPTION,
    });
  }
  return entries;
};

let pickerDevices: MeterSelectEntry[] | 'failed' | null = null;
let pickerDevicesLoading = false;
let selectedMeterId: string | null = null;
let selectedMeterName: string | null = null;
let lastRenderSignature: string | null = null;
let deferredRenderPending = false;
// One selection write at a time. The Material picker is disabled while the
// request owns the persisted selection, and the handler also rejects a
// programmatic overlapping change. That keeps rollback anchored to the last
// confirmed selection instead of a stale pre-request snapshot.
let meterSelectionWriteInFlight = false;

const setMeterSelectionWriteBusy = (busy: boolean): void => {
  meterSelectionWriteInFlight = busy;
  if (settingsHomeyEnergyMeterSelect) settingsHomeyEnergyMeterSelect.disabled = busy;
};

/** Whether a whole-home meter is chosen yet — feeds the no-readings banner hint. */
export const hasChosenWholeHomeMeter = (): boolean => selectedMeterId !== null;

/** The chosen whole-home meter id; `null` while none is chosen yet. */
export const getChosenWholeHomeMeterId = (): string | null => selectedMeterId;

/** Keep the last known name for this selection if the silent meter drops out of the live report. */
export const getChosenWholeHomeMeterName = (): string | null => selectedMeterName;

const updateSelectedMeter = (id: string | null): void => {
  const devices = Array.isArray(pickerDevices) ? pickerDevices : [];
  const name = devices.find((meter) => meter.value === id)?.label
    ?? (selectedMeterId === id ? selectedMeterName : null);
  const changed = selectedMeterId !== id || selectedMeterName !== name;
  selectedMeterId = id;
  selectedMeterName = name;
  if (changed) document.dispatchEvent(new Event(WHOLE_HOME_METER_CHANGED));
};

const pickerContent = (devices: typeof pickerDevices): { entries: MeterSelectEntry[]; hint: string } => {
  if (devices === 'failed') {
    const label = selectedMeterId === null
      ? WHOLE_HOME_METER_UNAVAILABLE_OPTION
      : selectedMeterName ?? WHOLE_HOME_METER_SELECTED_OPTION;
    return {
      entries: [{ value: selectedMeterId ?? METER_NOT_CHOSEN_VALUE, label }],
      hint: WHOLE_HOME_METER_LOAD_FAILED,
    };
  }
  return {
    entries: buildMeterSelectEntries(devices ?? [], selectedMeterId, devices !== null),
    hint: devices?.length === 0 ? WHOLE_HOME_METER_NONE_FOUND_HINT : WHOLE_HOME_METER_HINT,
  };
};

const renderMeterOptions = (): void => {
  const select = settingsHomeyEnergyMeterSelect;
  if (!select) return;
  const selectedValue = selectedMeterId ?? METER_NOT_CHOSEN_VALUE;
  const { entries, hint } = pickerContent(pickerDevices);
  if (settingsHomeyEnergyMeterHint) settingsHomeyEnergyMeterHint.textContent = hint;
  if (settingsHomeyEnergyMeterRetry) {
    settingsHomeyEnergyMeterRetry.hidden = pickerDevices !== 'failed';
    settingsHomeyEnergyMeterRetry.disabled = pickerDevicesLoading;
  }
  // Rebuilding options closes an open menu mid-selection, so skip when nothing
  // changed (same guard as renderAdvancedDeviceOptions in advanced.ts).
  const signature = JSON.stringify([entries, selectedValue]);
  if (signature === lastRenderSignature) return;
  // If the menu is open (e.g. the lazy device fetch lands while the user is
  // choosing), defer the rebuild to menu close instead of yanking it shut.
  // One pending listener is enough — the deferred run re-reads current state.
  if (select.open) {
    if (!deferredRenderPending) {
      deferredRenderPending = true;
      select.addEventListener('closed', () => {
        deferredRenderPending = false;
        renderMeterOptions();
      }, { once: true });
    }
    return;
  }
  lastRenderSignature = signature;
  select.replaceChildren(
    ...entries.map((entry) => createSelectOption(entry.value, entry.label, entry.value === selectedValue)),
  );
  select.value = selectedValue;
};

/** Re-render unconditionally: drop the signature cache, then render. */
const forceRenderMeterOptions = (): void => {
  lastRenderSignature = null;
  renderMeterOptions();
};

// Refetched on each visible sync, so a meter paired in Homey shows up without a
// reload. The endpoint rejects when it has no answer (unreadable or warming-up
// report), so an empty list is the home's real meter list; a failed fetch
// keeps the last good one.
const refreshPickerDevices = async (): Promise<void> => {
  if (pickerDevicesLoading) return;
  pickerDevicesLoading = true;
  if (settingsHomeyEnergyMeterRetry) settingsHomeyEnergyMeterRetry.disabled = true;
  try {
    pickerDevices = toMeterDeviceOptions(
      await callApi<HomeyEnergyMeterEntry[]>('GET', HOMEY_ENERGY_METERS_PATH),
    );
    updateSelectedMeter(selectedMeterId);
  } catch (error) {
    if (!Array.isArray(pickerDevices) || pickerDevices.length === 0) pickerDevices = 'failed';
    void logSettingsError('Failed to load meters for the whole-home meter picker', error, 'homeyEnergyMeter');
  } finally {
    pickerDevicesLoading = false;
    renderMeterOptions();
  }
};

/** Adopt a freshly read selection without changing source-owned visibility. */
export const syncHomeyEnergyMeterSelection = (selectedId: string | null): void => {
  updateSelectedMeter(selectedId);
  if (settingsHomeyEnergyMeterField?.hidden === false) renderMeterOptions();
};

// Capacity settings also load on Overview and Simulation. Only the visible
// Main picker needs the inventory read, including the power step of setup.
const refreshVisibleMeterPicker = (): void => {
  if (state.activePanel !== 'limits' || (currentSetupJourney() === 'hardCap' && hasReceivedSetupPower())) return;
  if (getHomeScope().selectedHomeId !== MAIN_HOME_ID || settingsHomeyEnergyMeterField?.hidden !== false) return;
  void refreshPickerDevices();
};

/** Visibility-only variant for callers that don't re-read the setting (uses the stored selection). */
export const syncHomeyEnergyMeterVisibility = (powerSource: string): void => {
  const visible = powerSource === 'homey_energy';
  if (settingsHomeyEnergyMeterField) settingsHomeyEnergyMeterField.hidden = !visible;
  if (!visible) return;
  renderMeterOptions();
  refreshVisibleMeterPicker();
};

const composeMainMeterSaveRefusal = (
  refusal: SettingsUiHomesSaveRefusal,
): string => {
  if (refusal.reason === 'meter_in_use') {
    return composeDraftErrorLine({ kind: 'meter_in_use', otherName: refusal.otherName });
  }
  if (refusal.reason === 'degraded') return HOMES_MAIN_METER_SAVE_DEGRADED;
  return WHOLE_HOME_METER_SAVE_FAILED;
};

/** The requested change, or `null` when nothing actionable was picked. */
const resolveRequestedMeterChange = (select: NonNullable<typeof settingsHomeyEnergyMeterSelect>): string | null => {
  if (meterSelectionWriteInFlight) {
    forceRenderMeterOptions();
    return null;
  }
  const next = select.value;
  // The placeholder is not a choice.
  if (next === METER_NOT_CHOSEN_VALUE || next === selectedMeterId) return null;
  return next;
};

const handleMeterSelectionChange = async (): Promise<void> => {
  const select = settingsHomeyEnergyMeterSelect;
  if (!select) return;
  const next = resolveRequestedMeterChange(select);
  if (next === null) return;
  const previous = selectedMeterId;
  setMeterSelectionWriteBusy(true);
  // Every branch below releases the lock as soon as ITS write is over, before
  // awaiting a toast dwell. `released` keeps the finally backstop from
  // clobbering the busy flag a newer write may have taken during that dwell:
  // the flag guards whichever write is in flight, not this handler's lifetime.
  let released = false;
  const releaseWriteLock = (): void => {
    if (released) return;
    released = true;
    setMeterSelectionWriteBusy(false);
  };
  try {
    // The one atomic op: names the meter AND asserts the Homey Energy source
    // (the seam skips rewriting an unchanged source). This is also what
    // completes a drafted source switch — the picker only renders under the
    // Homey Energy source, chosen or drafted.
    const response = await callApi<SettingsUiHomesSaveResponse>(
      'POST',
      SETTINGS_UI_HOMES_SAVE_PATH,
      { op: 'set_power_source', source: 'homey_energy', meterDeviceId: next },
    );
    if (!response.ok) {
      const refusal = response;
      // The write is over, so release the picker BEFORE the dwell: the refusal
      // tells the owner to pick another meter, but the select disables while
      // busy, so holding the lock through the five-second toast would bar the
      // user from acting on the very instruction on screen (same
      // release-before-dwell as `postHomesSaveOp` in homesSettings.ts).
      releaseWriteLock();
      forceRenderMeterOptions();
      // Error dwell: a refusal is an instruction to read, not an acknowledgement.
      await showToast(
        composeMainMeterSaveRefusal(refusal),
        'warn',
        { durationMs: ERROR_DURATION_MS },
      );
      return;
    }
    updateSelectedMeter(next);
    applySettingsPatch({ [HOMEY_ENERGY_METER_DEVICE_ID]: next, [POWER_SOURCE]: 'homey_energy' });
    releaseWriteLock();
    forceRenderMeterOptions();
    await showToast(WHOLE_HOME_METER_SAVED, 'ok');
  } catch (error) {
    // Roll the select back so the screen never shows an unsaved choice as
    // current alongside the failure toast.
    updateSelectedMeter(previous);
    // Same release-before-dwell as the refusal branch: the failed write is
    // over, so the failure toast must not keep the picker locked either.
    releaseWriteLock();
    forceRenderMeterOptions();
    await logSettingsError('Failed to save whole-home meter', error, 'homeyEnergyMeter');
    await showToastError(error, WHOLE_HOME_METER_SAVE_FAILED);
  } finally {
    releaseWriteLock();
  }
};

export const initHomeyEnergyMeterHandlers = (): void => {
  // Returning from a meter area reveals the picker without reloading capacity.
  let previousHome = getHomeScope().selectedHomeId;
  subscribeToHomeScope(() => {
    const { selectedHomeId } = getHomeScope();
    if (previousHome !== selectedHomeId) refreshVisibleMeterPicker();
    previousHome = selectedHomeId;
  });
  settingsHomeyEnergyMeterRetry?.addEventListener('click', () => {
    void refreshPickerDevices();
  });
  settingsHomeyEnergyMeterSelect?.addEventListener('change', () => {
    void handleMeterSelectionChange();
  });
};
