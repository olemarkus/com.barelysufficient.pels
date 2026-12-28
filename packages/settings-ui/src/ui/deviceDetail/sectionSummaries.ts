import { resolveManagedState, state } from '../state.ts';
import { isLastResortConfigured, readLastResortSetup } from '../devicePowerSetup.ts';
import { findSetupEntry } from '../devicePowerSetupSockets.ts';
import { isPriceOnlyDevice } from '../operatingMode.ts';
import { resolvePowerSourceText } from './powerSource.ts';
import { usesLastResortControls } from './controlState.ts';
import { solarSetupMissingFor } from './solarAvailability.ts';
import { supportsPowerLimiting } from './temperaturePolicy.ts';
import { supportsTemperatureDevice, type SettingsUiDeviceDetailItem } from '../deviceUtils.ts';
import { evLowersChargingLevelFirst, resolveDeviceDetailKind } from '../deviceKind.ts';

/**
 * The one-line summaries in the headers of the device page's Price response and
 * Power cards. Both cards are closed when the page opens, so the page
 * reads as a summary of what PELS does with the device, and each opens to
 * change it. A card the owner opens stays open until the page closes.
 * Solar surplus joins them while the home still needs something for it.
 */
const DISCLOSURE_IDS = ['device-detail-delta-disclosure', 'device-detail-shedding-disclosure'] as const;

const degrees = (value: number): string => `${Number(Math.abs(value).toFixed(1))}°`;

/** `On · +2.5° cheap, −2° expensive`, `On`, or `Off`. */
export const resolvePriceResponseSummary = (device: SettingsUiDeviceDetailItem): string => {
  const config = state.priceOptimizationSettings[device.id];
  if (config?.enabled !== true) return 'Off';
  if (!supportsTemperatureDevice(device)) return 'On';
  const parts = [
    config.cheapDelta !== 0 ? `+${degrees(config.cheapDelta)} cheap` : null,
    config.expensiveDelta !== 0 ? `−${degrees(config.expensiveDelta)} expensive` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? `On · ${parts.join(', ')}` : 'On';
};

const limitingAction = (device: SettingsUiDeviceDetailItem): string => {
  if (resolveDeviceDetailKind(device) === 'ev_charger') {
    return evLowersChargingLevelFirst(device) ? 'lowers the charging level' : 'pauses charging';
  }
  const behavior = state.shedBehaviors[device.id];
  if (behavior?.action === 'set_temperature') return `lowers to ${degrees(behavior.temperature)}`;
  if (behavior?.action === 'set_step') return 'steps down';
  return 'turns off';
};

/** The effective limiting setup, including a saved last-resort relay. Without a meter, where its power comes from. */
export const resolvePowerLimitingSummary = (device: SettingsUiDeviceDetailItem): string => {
  if (isPriceOnlyDevice(device.id)) return resolvePowerSourceText(device, findSetupEntry(device.id)).line;
  const managed = resolveManagedState(device.id);
  if (isLastResortConfigured(device.id)) {
    if (readLastResortSetup(device.id)?.maximumW === undefined) return 'Last resort · check setup';
    return managed ? 'On · last resort' : 'Last resort · requires management';
  }
  if (usesLastResortControls(device)) {
    return state.controllableMap[device.id] === true ? 'On · needs Maximum power' : 'Off · no power reading';
  }
  return managed && supportsPowerLimiting(device) && state.controllableMap[device.id] === true
    ? `On · ${limitingAction(device)} when limiting`
    : 'Off';
};

const setText = (id: string, text: string): void => {
  const el = document.getElementById(id);
  if (el && el.textContent !== text) el.textContent = text;
};

const SOLAR_SURPLUS_SUMMARY = 'Self-consume instead of exporting';
const SOLAR_SURPLUS_MISSING_SUMMARY = 'Not available yet';

export const renderDeviceDetailSectionSummaries = (device: SettingsUiDeviceDetailItem): void => {
  setText('device-detail-delta-summary', resolvePriceResponseSummary(device));
  setText('device-detail-shedding-summary', resolvePowerLimitingSummary(device));
  setText(
    'device-detail-surplus-summary',
    solarSetupMissingFor(device.id) ? SOLAR_SURPLUS_MISSING_SUMMARY : SOLAR_SURPLUS_SUMMARY,
  );
};

/** As a page opens: the Solar surplus card starts closed while the home still needs something for it. */
export const syncSolarDisclosureOnOpen = (deviceId: string): void => {
  const disclosure = document.getElementById('device-detail-surplus-disclosure') as HTMLDetailsElement | null;
  if (disclosure) disclosure.open = !solarSetupMissingFor(deviceId);
};

/** Close both cards for the next device page; one opened meanwhile stays open until then. */
export const resetDeviceDetailSectionDisclosures = (): void => {
  for (const id of DISCLOSURE_IDS) {
    const disclosure = document.getElementById(id) as HTMLDetailsElement | null;
    if (disclosure?.open) disclosure.open = false;
  }
};
