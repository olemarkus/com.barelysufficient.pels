import type { ChargingAccessStatus, ChargingCurrentRead } from '../../../contracts/src/chargingControl.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import type { SettingsUiDeviceDetailItem } from './deviceUtils.ts';
import type { SetupRecommendation } from './recommendationsModel.ts';

/**
 * A charger whose built-in current control runs on the saved key's Flow
 * actions. A Flow holding the current (`currentRoute: 'flow'`) or a shared
 * installation's coordinating charger keeps control without the key.
 */
export const chargerRunsOnHomeyApiKey = (device: ChargingCurrentRead): boolean => (
  device.setup.method === 'built_in' && device.currentRoute === 'built_in'
  && device.supportsAppAction && !device.capabilityWritable
);

const joinNames = (names: readonly string[]): string => (
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
);

/**
 * The saved Homey API key that Homey refuses (`permission_denied`: no Flow
 * permission, or revoked) while managed devices run on it. One warning for the
 * shared key, opening the first such device on its key block. A key Homey
 * could not be reached to check (`unavailable`) is transient and the runtime
 * checks it again, so it raises nothing. Callers pass managed devices only.
 */
export const resolveRefusedHomeyApiKeyRecommendations = (
  access: ChargingAccessStatus,
  chargers: readonly ChargingCurrentRead[],
  batteries: readonly SettingsUiDeviceDetailItem[],
): SetupRecommendation[] => {
  if (!access.configured || access.state !== 'permission_denied') return [];
  const dependents = [
    ...chargers.filter(chargerRunsOnHomeyApiKey).map((device) => ({
      id: device.deviceId, name: device.name, focus: 'charging-control' as const,
    })),
    ...batteries.filter((device) => device.batteryUsesHomeyApiKey).map((device) => ({
      id: device.id, name: device.name, focus: 'battery-api-key' as const,
    })),
  ];
  const [first] = dependents;
  if (first === undefined) return [];
  const names = joinNames(dependents.map(({ name }) => formatDisplayDeviceName(name)));
  return [{
    id: 'homey-api-key-refused',
    version: 1,
    category: 'warning',
    title: 'Replace the Homey API key',
    body: `Homey refuses the saved API key, so PELS cannot control ${names}. `
      + 'In the Homey Web App → Settings → API Keys, create a key with Flow permission, '
      + 'then save it on the device page.',
    actionLabel: 'Replace key',
    target: { kind: 'device', deviceId: first.id, focus: first.focus },
  }];
};
