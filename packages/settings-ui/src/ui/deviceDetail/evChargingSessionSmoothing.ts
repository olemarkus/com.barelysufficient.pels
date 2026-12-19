import { Fragment, h, render } from 'preact';
import {
  isEvChargingSessionSmoothingSettings,
  normalizeEvChargingSessionSmoothingSettings,
  resolveEvChargingManualAllowance,
  type EvChargingSessionSmoothingPreference,
} from '../../../../shared-domain/src/settings/evChargingSessionSmoothing.ts';
import { EV_CHARGING_SESSION_SMOOTHING } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { SETTINGS_UI_BOOTSTRAP_PATH } from '../../../../contracts/src/settingsUi/paths.ts';
import { asUnknownRecord, isUnknownRecord } from '../../../../shared-domain/src/recordGuards.ts';
import { resolvePlanPriceCostDisplay } from '../../../../shared-domain/src/planPriceWidgetCopy.ts';
import { callApi, getSetting, getSettingFresh, setSetting } from '../homey.ts';
import { isIncompleteDecimalText, normalizeDecimalText } from '../decimalField.ts';
import { isEvChargerDevice } from '../deviceKind.ts';
import type { MdFilledTextFieldElement, MdSwitchElement } from '../dom.ts';
import { logSettingsError } from '../logging.ts';
import { showToast, showToastError } from '../toast.ts';
import { state, type SettingsUiDeviceView } from '../state.ts';
import { createSerializedAsyncRunner } from './settingsWrite.ts';
import { isDeviceSmartTaskCandidate } from './smartTaskBox.ts';
import { getPricesReadModel } from '../prices.ts';
import { dismissChargingBreaksRecommendation } from '../chargingBreaksRecommendation.ts';
import { MdDecimalField } from '../views/materialWebJSX.tsx';

const row = document.querySelector<HTMLElement>('#device-detail-charging-session-smoothing');
const toggle = document.querySelector<MdSwitchElement>('#device-detail-charging-session-smoothing-enabled');
const allowanceRow = document.querySelector<HTMLElement>('#device-detail-charging-break-allowance');
const ALLOWANCE_FIELD_ID = 'device-detail-charging-break-allowance-amount';
const ALLOWANCE_LABEL = 'Extra cost allowed per avoided break';
const serialize = createSerializedAsyncRunner();
let renderGeneration = 0;
let openDeviceId: string | null = null;
let shownAllowance: { deviceId: string; priceUnit: string; value: string } | null = null;
// A recommendation opened this charger at the switch; the row shows only once its
// Smart task eligibility has been read, so the landing waits for it.
let focusRequestDeviceId: string | null = null;

export const loadEvChargingSessionSmoothingSettings = async (): Promise<void> => {
  try {
    const raw = await getSetting(EV_CHARGING_SESSION_SMOOTHING);
    if (isUnknownRecord(raw)) {
      state.evChargingSessionSmoothingSettings = normalizeEvChargingSessionSmoothingSettings(raw);
      state.evChargingSessionSmoothingLoaded = true;
    }
  } catch (error) {
    await logSettingsError('Failed to load charging session settings', error, 'loadEvChargingSessionSmoothingSettings');
  }
};

const supportsSessionSmoothing = (device: SettingsUiDeviceView | null): device is SettingsUiDeviceView => (
  isEvChargerDevice(device) && device !== null && state.managedMap[device.id] === true
    && (state.evChargingSessionSmoothingSettings[device.id] !== undefined || isDeviceSmartTaskCandidate(device.id))
);

const readMoneyUnit = async (): Promise<string> => {
  const { combinedPrices, priceSetup, priceTimeline } = await getPricesReadModel();
  const combined = asUnknownRecord(combinedPrices);
  const storedScheme = typeof combined?.priceScheme === 'string' ? combined.priceScheme : undefined;
  const activeScheme = priceSetup?.state === 'resolved' ? priceSetup.setup.source.scheme : storedScheme;
  if (priceTimeline.state === 'ready') {
    return resolvePlanPriceCostDisplay({
      priceScheme: activeScheme ?? (priceTimeline.priceUnit === 'øre/kWh' ? 'norway' : 'homey'),
      priceUnit: priceTimeline.priceUnit,
    }).costUnit;
  }
  if (activeScheme === 'norway') return resolvePlanPriceCostDisplay({ priceScheme: activeScheme }).costUnit;
  if (!activeScheme || activeScheme !== storedScheme || typeof combined?.priceUnit !== 'string') return '';
  return resolvePlanPriceCostDisplay({ priceScheme: activeScheme, priceUnit: combined.priceUnit }).costUnit;
};

const renderAllowanceField = (next: typeof shownAllowance): void => {
  if (!allowanceRow) return;
  allowanceRow.hidden = next === null;
  if (next && shownAllowance?.deviceId === next.deviceId && shownAllowance.priceUnit === next.priceUnit
    && shownAllowance.value === next.value) return;
  shownAllowance = next;
  render(next === null ? null : h(Fragment, null,
    h('span', { class: 'field__label pels-text-settings-label' }, ALLOWANCE_LABEL),
    h(MdDecimalField, {
      key: next.deviceId,
      id: ALLOWANCE_FIELD_ID,
      'aria-label': ALLOWANCE_LABEL,
      'suffix-text': next.priceUnit,
      placeholder: 'Automatic',
      value: next.value,
      disabled: !next.priceUnit,
    }),
    h('small', { class: 'field__hint' }, next.priceUnit
      ? 'Leave empty for Automatic. Each avoided break is worth 1 kWh at the plan’s average price.'
      : 'A price currency is needed to set an amount.'),
  ), allowanceRow);
};

const consumeFocusRequest = (): void => {
  if (!row || !toggle || row.hidden || focusRequestDeviceId !== openDeviceId) return;
  focusRequestDeviceId = null;
  row.closest('details')?.setAttribute('open', '');
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  toggle.focus({ preventScroll: true });
};

/** Land on "Avoid charging breaks" for this charger, now or once its row shows. */
export const requestChargingBreaksFocus = (deviceId: string): void => {
  focusRequestDeviceId = deviceId;
  consumeFocusRequest();
};

export const renderEvChargingSessionSmoothing = async (device: SettingsUiDeviceView | null): Promise<void> => {
  const generation = ++renderGeneration;
  if (!row || !toggle) return;
  if (focusRequestDeviceId !== null && focusRequestDeviceId !== device?.id) focusRequestDeviceId = null;
  if (!supportsSessionSmoothing(device)) {
    openDeviceId = null;
    row.hidden = true;
    renderAllowanceField(null);
    return;
  }
  if (openDeviceId !== device.id) renderAllowanceField(null);
  openDeviceId = device.id;
  row.hidden = false;
  toggle.disabled = false;
  const preference = state.evChargingSessionSmoothingSettings[device.id];
  toggle.selected = preference !== undefined;
  consumeFocusRequest();
  if (!preference || !allowanceRow) {
    renderAllowanceField(null);
    return;
  }
  if (shownAllowance === null) renderAllowanceField({ deviceId: device.id, priceUnit: '', value: '' });
  const priceUnit = await readMoneyUnit().catch(() => shownAllowance?.priceUnit ?? '');
  if (generation !== renderGeneration) return;
  const amount = resolveEvChargingManualAllowance(preference, priceUnit);
  renderAllowanceField({ deviceId: device.id, priceUnit, value: amount === undefined ? '' : String(amount) });
};

/** A null WebView read needs fresh owner evidence of absence, never a page snapshot. */
const readWritableSettings = async () => {
  let raw = await getSettingFresh(EV_CHARGING_SESSION_SMOOTHING);
  if (raw == null) {
    const bootstrap = asUnknownRecord(await callApi<unknown>('GET', SETTINGS_UI_BOOTSTRAP_PATH));
    raw = asUnknownRecord(bootstrap?.settings)?.[EV_CHARGING_SESSION_SMOOTHING];
  }
  if (!isEvChargingSessionSmoothingSettings(raw)) {
    throw new Error('Charging session settings could not be read. Try again.');
  }
  return { ...raw };
};

type HandlerDeps = {
  getCurrentDetailDeviceId: () => string | null;
  refreshOpenDeviceDetail: () => void;
};

/**
 * Merge one charger's choice into a fresh map and save it; throws when it
 * cannot. Resolves false when there is nothing to confirm: a concurrent opt-out
 * left no amount to change, or the recommendation's dismissal failed and said so.
 */
const writePreference = async (
  deviceId: string,
  toggleValue: EvChargingSessionSmoothingPreference | undefined,
  changesAllowance: boolean,
): Promise<boolean> => {
  const next = await readWritableSettings();
  if (changesAllowance && !next[deviceId]) return false; // A concurrent opt-out also hides the amount.
  const optingOut = toggleValue === undefined && next[deviceId] !== undefined;
  if (toggleValue === undefined) delete next[deviceId];
  else next[deviceId] = changesAllowance ? toggleValue : next[deviceId] || toggleValue;
  await setSetting(EV_CHARGING_SESSION_SMOOTHING, next);
  state.evChargingSessionSmoothingSettings = normalizeEvChargingSessionSmoothingSettings(next);
  state.evChargingSessionSmoothingLoaded = true;
  if (!optingOut) return true;
  // Switching a saved opt-in off is a choice: its recommendation is not offered again.
  return dismissChargingBreaksRecommendation(deviceId);
};

/**
 * The Charging card's switch write, for setup: on keeps a saved amount, off
 * removes the charger's entry. Rejects when the map cannot be read or saved.
 */
export const saveChargingBreaksEnabled = async (deviceId: string, enabled: boolean): Promise<void> => {
  await serialize(() => writePreference(deviceId, enabled ? true : undefined, false));
};

const savePreference = (
  deviceId: string,
  toggleValue: EvChargingSessionSmoothingPreference | undefined,
  refresh: () => void,
  changesAllowance = false,
): Promise<void> => serialize(async () => {
  try {
    if (!await writePreference(deviceId, toggleValue, changesAllowance)) return;
    void showToast('Saved', 'ok', { durationMs: 1500 });
  } catch (error) {
    if (changesAllowance && shownAllowance?.deviceId === deviceId) {
      const field = document.querySelector<MdFilledTextFieldElement>(`#${ALLOWANCE_FIELD_ID}`);
      if (field) field.value = shownAllowance.value;
    }
    // Back to what is stored: the switch and the amount field follow the saved entry.
    if (openDeviceId === deviceId && toggle) {
      toggle.selected = state.evChargingSessionSmoothingSettings[deviceId] !== undefined;
    }
    await logSettingsError('Failed to save charging session settings', error, 'device detail');
    await showToastError(error, 'Failed to save charging session settings.');
  } finally {
    refresh();
  }
});

export const initEvChargingSessionSmoothingHandlers = (deps: HandlerDeps): void => {
  document.addEventListener('device-smart-task-candidates-changed', deps.refreshOpenDeviceDetail);
  document.addEventListener('prices-updated', deps.refreshOpenDeviceDetail);
  toggle?.addEventListener('change', async () => {
    const deviceId = deps.getCurrentDetailDeviceId();
    if (!deviceId || !toggle || openDeviceId !== deviceId || row?.hidden !== false
      || state.managedMap[deviceId] !== true) return;
    await savePreference(deviceId, toggle.selected ? true : undefined, deps.refreshOpenDeviceDetail);
  });
  allowanceRow?.addEventListener('input', (event) => {
    const field = event.target as MdFilledTextFieldElement;
    if (field.id === ALLOWANCE_FIELD_ID) field.setCustomValidity('');
  });
  allowanceRow?.addEventListener('change', async (event) => {
    const deviceId = deps.getCurrentDetailDeviceId();
    const field = event.target as MdFilledTextFieldElement;
    if (!deviceId || shownAllowance?.deviceId !== deviceId || !shownAllowance.priceUnit
      || state.managedMap[deviceId] !== true || !toggle?.selected || field.id !== ALLOWANCE_FIELD_ID) return;
    const text = normalizeDecimalText(field.value);
    const amount = Number(text);
    if (isIncompleteDecimalText(text) || !Number.isFinite(amount) || amount < 0) {
      field.setCustomValidity('Enter zero or a positive amount.');
      field.reportValidity();
      return;
    }
    await savePreference(
      deviceId, text === '' ? true : { maxExtraCostPerBreak: amount, priceUnit: shownAllowance.priceUnit },
      deps.refreshOpenDeviceDetail, true,
    );
  });
};
