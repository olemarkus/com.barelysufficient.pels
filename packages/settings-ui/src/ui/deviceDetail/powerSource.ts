import type { DevicePowerSetupEntry } from '../../../../contracts/src/settingsUi/devices.ts';
import type { ExpectedPowerOverride } from '../../../../contracts/src/types.ts';
import { formatDisplayDeviceName } from '../../../../shared-domain/src/displayDeviceName.ts';
import { HOMEY_ENERGY_SETUP_DOCS_URL } from '../../../../shared-domain/src/homeyEnergySetup.ts';
import { DEVICE_EXPECTED_POWER_OVERRIDES } from '../../../../shared-domain/src/settings/settingsKeys.ts';
import { readDeviceSetupEntries } from '../devicePowerSetup.ts';
import { powerReadingWays, resolveUnreadPowerNeed } from '../devicePowerNeed.ts';
import { getSetting } from '../homey.ts';
import { logSettingsError } from '../logging.ts';
import { state, type SettingsUiDeviceView } from '../state.ts';
import { readRecordSetting } from './settingsWrite.ts';

/**
 * The head of a device page's Power section: where PELS gets the device's
 * power. A device's power comes from its own meter, a metering socket or Homey
 * Energy. A figure from the legacy "Set expected power" Flow card is no
 * reading, so it is named under the line. A device with no reading says how
 * to give it one, and asks for Homey Energy only
 * where its card does (`notes/device-power-sources.md`).
 */

/**
 * The stored expected-power figures: Flow-set ones, and ones typed in
 * "Power when running" (`expectedPower.ts`). On a relay without a reading a
 * typed one prefills a last-resort maximum.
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

/** The reading of a device with no setup entry (a charger, a native-current adapter), named by its origin. */
const unlistedReadingLine = (device: SettingsUiDeviceView): string => {
  const now = device.measuredPowerKw === undefined ? '' : `, now ${watts(device.measuredPowerKw * 1000)}`;
  const ownMeter = device.capabilities?.some((id) => id === 'measure_power' || id === 'meter_power') === true;
  return `${ownMeter ? 'Measured by this device' : 'From Homey Energy'}${now}`;
};

/** What the Power section says about where the device's power comes from. */
export function resolvePowerSourceText(
  device: SettingsUiDeviceView, entry: DevicePowerSetupEntry | undefined,
): PowerSourceText {
  const flow = device.expectedPowerSource === 'manual'
    ? `A Flow sets its expected power to ${watts(device.expectedPowerKw * 1000)}.` : null;
  const measured = entry ? measuredLine(entry) : null;
  if (measured) {
    const learning = device.expectedPowerSource === 'default' ? 'PELS is learning this device’s running power.' : null;
    return { line: measured, hint: flow ?? learning, homeyLink: null };
  }
  if (entry?.homeyEnergyW !== undefined) {
    const line = `From Homey Energy: ${watts(entry.homeyEnergyW)} when on`;
    return { line, hint: flow, homeyLink: 'Change in Homey' };
  }
  if (device.powerCapable === true) return { line: unlistedReadingLine(device), hint: flow, homeyLink: null };
  const need = resolveUnreadPowerNeed(device);
  // A last-resort relay has chosen its way, and one awaiting its Maximum power is told so under the switch.
  const ways = entry && entry.lastResortMaximumW === undefined && need !== 'maximum_power'
    ? powerReadingWays(device.id) : null;
  return {
    line: 'No power reading',
    hint: flow ?? ways,
    homeyLink: need === 'homey_energy' ? 'Set up power use in Homey' : null,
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
