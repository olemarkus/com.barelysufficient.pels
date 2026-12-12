import { needsHomeyEnergySetup } from '../../../shared-domain/src/homeyEnergySetup.ts';
import {
  isLastResortConfigured, isLastResortOffered, offersLastResortWithoutMeter, readDeviceSetupEntries,
} from './devicePowerSetup.ts';
import { hasMeteringSocketChoice } from './devicePowerSetupSockets.ts';
import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import { resolveManagedState, state } from './state.ts';

// What a device without a power reading needs, in the words guided setup,
// Needs setup, the device page, the Devices list and Overview share
// (`notes/device-power-sources.md`).

const findSetupEntry = (deviceId: string) => readDeviceSetupEntries().find(({ id }) => id === deviceId);

/**
 * The ways to give a device without a power reading one, in the words guided
 * setup, Needs setup and the device page share: a metering socket (when one is
 * free), “Energy used when on” in Homey, or last resort (for an on/off switch).
 */
export const powerReadingWays = (deviceId: string): string => {
  const entry = findSetupEntry(deviceId);
  const ways = [
    entry && hasMeteringSocketChoice(entry) ? 'choose a metering socket' : null,
    'set “Energy used when on” in Homey',
    offersLastResortWithoutMeter(deviceId) ? 'limit it as a last resort with a Maximum power' : null,
  ].filter((way): way is string => way !== null);
  const last = ways.pop() ?? '';
  const sentence = ways.length > 0 ? `${ways.join(', ')}, or ${last}` : last;
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
};

/** Help choose a setup for a device without a power reading. */
export const devicePowerSetupGuidance = (deviceId: string): string | null => {
  const entry = findSetupEntry(deviceId);
  return !entry || entry.sourceId ? null : `No power reading. ${powerReadingWays(deviceId)}`;
};

/**
 * What a managed device without a power reading needs while its Power-limit
 * control is on: a Maximum power where its setup offers last resort, the same
 * answer its card gives, otherwise “Energy used when on” in Homey. With
 * Power-limit control off it needs nothing: PELS leaves it alone.
 */
export const resolveUnreadPowerNeed = (
  device: SettingsUiDeviceListItem,
): 'none' | 'maximum_power' | 'homey_energy' => {
  if (!needsHomeyEnergySetup(device) || isLastResortConfigured(device.id)) return 'none';
  if (!resolveManagedState(device.id) || state.controllableMap[device.id] !== true) return 'none';
  return isLastResortOffered(device.id) ? 'maximum_power' : 'homey_energy';
};
