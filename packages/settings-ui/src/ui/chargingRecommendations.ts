import type { ChargingAccessStatus, ChargingCurrentRead } from '../../../contracts/src/chargingControl.ts';
import type { SetupRecommendation } from './recommendationsModel.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import {
  FINISH_CHARGING_SETUP, hasBuiltInChargingAccess, lacksChargingCurrentRoute,
  needsVehicleChargingConsent, requiresChargingAppUpdate, usesInstallationCurrentWithoutSetup,
} from './chargingSetupFacts.ts';
import { chargerRunsOnHomeyApiKey } from './homeyApiKeyRecommendation.ts';

/**
 * A car PELS controls whose app offers a companion device the owner has not
 * paired. Its own recommendation, beside the setup one: control works without
 * it, so it is advice the owner may dismiss.
 */
function missingCompanionRecommendation(device: ChargingCurrentRead): SetupRecommendation[] {
  if (device.missingCompanion !== 'vehicle_location' || device.setup.confirmation !== 'vehicle') return [];
  const name = formatDisplayDeviceName(device.name);
  return [{
    id: `charging-vehicle-location:${encodeURIComponent(device.deviceId)}`,
    version: 1,
    category: 'recommendation',
    title: `Add the location device for ${name}`,
    body: 'PELS cannot see where this car is, so it treats every AC charging session as charging at home. '
      + 'In Homey, add the car’s Location & navigation device from Tesla Car & Energy. '
      + 'PELS then controls charging only while the car is at home.',
    actionLabel: 'Review device',
    target: { kind: 'device', deviceId: device.deviceId },
  }];
}

export function chargingRecommendations(
  devices: readonly ChargingCurrentRead[],
  access: ChargingAccessStatus,
): SetupRecommendation[] {
  return [...setupRecommendations(devices, access), ...devices.flatMap(missingCompanionRecommendation)];
}

// A charger no Flow controls is told so: until the key is added, nothing sets its current.
// With a key already saved, what is left is choosing built-in control.
const keySetupBody = (device: ChargingCurrentRead, access: ChargingAccessStatus): string => (
  `${lacksChargingCurrentRoute(device)
    ? 'Nothing changes the charging current of this device yet. ' : 'PELS can set the charging current itself. '}`
  + (access.configured
    ? 'Choose built-in control on its device page.'
    : 'Add a Homey API key with Flow permission on its device page. '
      + 'One key works for all supported cars and chargers on this Homey.')
);

// A saved key states its own trouble: its block on the device page, and the
// shared warning when Homey refuses it (`homeyApiKeyRecommendation.ts`).
const builtInControlNeedsNoSetup = (device: ChargingCurrentRead, access: ChargingAccessStatus): boolean => (
  device.setup.method === 'built_in'
  && (hasBuiltInChargingAccess(device, access) || (chargerRunsOnHomeyApiKey(device) && access.configured))
);

function setupRecommendations(
  devices: readonly ChargingCurrentRead[],
  access: ChargingAccessStatus,
): SetupRecommendation[] {
  return devices.flatMap((device): SetupRecommendation[] => {
    if (device.sharedInstallation || usesInstallationCurrentWithoutSetup(device)) return [];
    let kind: string;
    let title: string;
    let body: string;
    const name = formatDisplayDeviceName(device.name);
    const usesExistingFlow = device.setup.method === 'flow' && device.flowCheck === 'conflict';
    if (requiresChargingAppUpdate(device) && !usesExistingFlow) {
      kind = 'charging-setup';
      title = `Set up charging-current control for ${name}`;
      body = 'Update the charger’s app in Homey to use built-in current control, or use a Flow.';
    } else if (device.setup.method === 'built_in' && device.currentRoute === 'flow') {
      kind = 'charging-paused';
      title = `Built-in current control is paused for ${name}`;
      body = 'A Flow sets the same charging current, and PELS cannot stop a Flow, so PELS leaves the current '
        + 'to the Flow for now. Remove the current-setting action from the Flow, then select Check again. '
        + 'To keep the Flow instead, choose Use a Flow on the device page.';
    } else if (needsVehicleChargingConsent(device)) {
      kind = 'charging-owner';
      title = `Choose how PELS controls ${name}`;
      body = 'Control either the car or its physical charger. '
        + 'Confirm your choice on the device page before enabling car control.';
    } else if (usesExistingFlow) {
      // The Flow route also defaults to 'flow'; only the scan proves a current-setting Flow exists.
      return [];
    } else if (builtInControlNeedsNoSetup(device, access)) return [];
    else {
      kind = 'charging-setup';
      title = `Set up charging-current control for ${name}`;
      body = device.capabilityWritable
        ? 'This device exposes writable current control. '
          + 'Review the installation and choose built-in control on its device page.'
        : keySetupBody(device, access);
    }
    return [{ id: `${kind}:${encodeURIComponent(device.deviceId)}`, version: 1, category: 'recommendation',
      title, body, actionLabel: kind === 'charging-owner' ? FINISH_CHARGING_SETUP : 'Review device',
      target: { kind: 'device', deviceId: device.deviceId,
        ...(kind === 'charging-owner' ? { focus: 'charging-control' as const } : {}) } }];
  });
}
