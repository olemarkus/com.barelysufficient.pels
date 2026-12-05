import type { DevicePowerSetupEntry } from '../../../../contracts/src/settingsUi/devices.ts';
import type { ExpectedPowerOverride } from '../../../../contracts/src/types.ts';
import { formatDisplayDeviceName } from '../../../../shared-domain/src/displayDeviceName.ts';
import {
  HOMEY_ENERGY_SETUP_DOCS_URL, needsHomeyEnergySetup,
} from '../../../../shared-domain/src/homeyEnergySetup.ts';
import { DEVICE_EXPECTED_POWER_OVERRIDES } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { powerReadingWays, readDeviceSetupEntries } from '../devicePowerSetup.ts';
import { getSetting } from '../homey.ts';
import { logSettingsError } from '../logging.ts';
import { state, type SettingsUiDeviceView } from '../state.ts';
import { readRecordSetting } from './settingsWrite.ts';

/**
 * The head of a device page's Power section: where PELS gets the device's
 * power. A device's power comes from its own meter, a metering socket or Homey
 * Energy; a figure from the legacy "Set expected power" Flow card is shown as
 * that Flow's. PELS asks for no figure: a device with none of these has no
 * power reading, and the line says how to give it one
 * (`notes/device-power-sources.md`).
 */

/**
 * The stored expected-power figures. PELS plans only with Flow-set ones; one
 * typed in the retired "Power when running" field prefills a last-resort
 * maximum.
 */
export const loadDeviceExpectedPowerOverrides = async () => {
  try {
    state.deviceExpectedPowerOverrides = readRecordSetting<ExpectedPowerOverride>(
      await getSetting(DEVICE_EXPECTED_POWER_OVERRIDES),
    );
  } catch (error) {
    await logSettingsError('Failed to load expected power overrides', error, 'loadDeviceExpectedPowerOverrides');
    state.deviceExpectedPowerOverrides = {};
  }
};

const watts = (value: number): string => `${Math.round(value).toLocaleString()} W`;

type PowerSourceText = { line: string; hint: string | null; homeyLink: string | null };

const measuredLine = (entry: DevicePowerSetupEntry): string | null => {
  if (entry.sourceId) {
    const socket = entry.sources.find(({ id }) => id === entry.sourceId);
    if (!socket) return 'Metering socket unavailable';
    const name = formatDisplayDeviceName(socket.name);
    if (!entry.sourceReady || socket.measuredPowerW === undefined) return `Waiting for a power reading from ${name}`;
    return `Measured by ${name}, now ${watts(socket.measuredPowerW)}`;
  }
  return entry.ownPowerW === undefined ? null : `Measured by this device, now ${watts(entry.ownPowerW)}`;
};

/** What the Power section says about where the device's power comes from. */
export function resolvePowerSourceText(
  device: SettingsUiDeviceView, entry: DevicePowerSetupEntry | undefined,
): PowerSourceText {
  const flow = device.expectedPowerSource === 'manual'
    ? `Set by a Flow: ${watts(device.expectedPowerKw * 1000)}` : null;
  const measured = entry ? measuredLine(entry) : null;
  if (measured) {
    const learning = device.expectedPowerSource === 'default' ? 'PELS is learning this device’s running power.' : null;
    return { line: measured, hint: flow ?? learning, homeyLink: null };
  }
  if (entry?.homeyEnergyW !== undefined) {
    const line = `From Homey Energy: ${watts(entry.homeyEnergyW)} when on`;
    return { line, hint: flow, homeyLink: 'Change in Homey' };
  }
  if (flow) return { line: flow, hint: null, homeyLink: null };
  if (device.powerCapable === true) return { line: 'Measured by this device', hint: null, homeyLink: null };
  // A last-resort relay has chosen its way: no reading is how it is limited.
  if (entry?.lastResortMaximumW !== undefined) return { line: 'No power reading', hint: null, homeyLink: null };
  return {
    line: 'No power reading',
    hint: entry ? powerReadingWays(device.id) : null,
    homeyLink: needsHomeyEnergySetup(device) ? 'Set up power use in Homey' : null,
  };
}

export function renderDevicePowerSource(device: SettingsUiDeviceView | null): void {
  const root = document.getElementById('device-detail-power-source');
  const line = document.getElementById('device-detail-power-source-line');
  const hint = document.getElementById('device-detail-power-source-hint');
  const link = document.getElementById('device-detail-homey-energy-setup');
  if (!root || !line || !hint || !link) return;
  root.hidden = device === null;
  if (!device) return;
  const text = resolvePowerSourceText(device, readDeviceSetupEntries().find(({ id }) => id === device.id));
  line.textContent = text.line;
  hint.hidden = text.hint === null;
  hint.textContent = text.hint ?? '';
  link.hidden = text.homeyLink === null;
  link.textContent = text.homeyLink ?? '';
  link.setAttribute('href', HOMEY_ENERGY_SETUP_DOCS_URL);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
}
