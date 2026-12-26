import { needsHomeyEnergySetup } from '../../../shared-domain/src/homeyEnergySetup.ts';
import {
  isLastResortConfigured, isLastResortOffered, offersLastResortWithoutMeter, readDeviceSetupEntries,
} from './devicePowerSetup.ts';
import { hasMeteringSocketChoice } from './devicePowerSetupSockets.ts';
import { supportsTemperatureDevice, type SettingsUiDeviceListItem } from './deviceUtils.ts';
import { isPriceOnlyDevice } from './operatingMode.ts';
import { resolveManagedState, state } from './state.ts';

// What a device without a power reading needs, in the words guided setup,
// Needs setup, the device page, the Devices list and Overview share
// (`notes/device-power-sources.md`).

const findSetupEntry = (deviceId: string) => readDeviceSetupEntries().find(({ id }) => id === deviceId);

const readingWays = (deviceId: string, includeManaged = false): string[] => {
  const entry = findSetupEntry(deviceId);
  return [
    ...(entry && hasMeteringSocketChoice(entry, includeManaged) ? ['choose a metering socket'] : []),
    'set “Energy used when on” in Homey',
  ];
};

const joinWays = (ways: string[]): string => {
  const last = ways.pop() ?? '';
  const sentence = ways.length > 0 ? `${ways.join(', ')}, or ${last}` : last;
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
};

/**
 * The ways to give a device without a power reading one, in the words guided
 * setup, Needs setup and the device page share: a metering socket (when one is
 * free), “Energy used when on” in Homey, or last resort (for an on/off switch).
 * Guided setup can also free a socket PELS manages, so it counts those.
 */
export const powerReadingWays = (deviceId: string, includeManaged = false): string => joinWays([
  ...readingWays(deviceId, includeManaged),
  ...(offersLastResortWithoutMeter(deviceId) ? ['limit it as a last resort with a Maximum power'] : []),
]);

/** The ways to a reading a Smart task can count energy from. Last resort gives none. */
export const smartTaskPowerWays = (deviceId: string): string => joinWays(readingWays(deviceId));

/** Help choose a setup for a device without a power reading. */
export const devicePowerSetupGuidance = (deviceId: string): string | null => {
  const entry = findSetupEntry(deviceId);
  return !entry || entry.sourceId ? null : `No power reading. ${powerReadingWays(deviceId)}`;
};

/**
 * What a managed device without a power reading needs while its Power-limit
 * control is on: a Maximum power where its setup offers last resort, the same
 * answer its card gives, otherwise “Energy used when on” in Homey. With
 * Power-limit control off it needs nothing: PELS leaves it alone. A home
 * without a meter has no power limit, and there a plain on/off device needs the
 * figure for its Smart task, which counts energy.
 */
export const resolveUnreadPowerNeed = (
  device: SettingsUiDeviceListItem,
): 'none' | 'maximum_power' | 'homey_energy' => {
  if (!needsHomeyEnergySetup(device)) return 'none';
  if (isPriceOnlyDevice(device.id)) {
    return resolveManagedState(device.id) && !supportsTemperatureDevice(device) ? 'homey_energy' : 'none';
  }
  if (isLastResortConfigured(device.id)) return 'none';
  if (!resolveManagedState(device.id) || state.controllableMap[device.id] !== true) return 'none';
  return isLastResortOffered(device.id) ? 'maximum_power' : 'homey_energy';
};
