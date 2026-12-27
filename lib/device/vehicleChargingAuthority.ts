import { resolveDeviceStartPolicy } from '../../packages/shared-domain/src/settings/deviceStartPolicy';
import type { ChargingCurrentSetup } from '../../packages/contracts/src/chargingControl';
import type { HomeyDeviceLike } from '../utils/types';
import { resolveChargingCurrentAdapter } from './chargingCurrentAdapter';
import type { DeviceControlSettings } from './deviceControlSettings';
import { isEvCarDeviceClass } from './evCarDeviceClass';
import { hasStandingCommandGrant } from './temperatureControlPosture';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import { resolveDeviceClassKey } from './transport/managerHelpers';

/**
 * A charger a car plugs into, as its integration identifies it, whatever class
 * Homey files it under. A device whose charging goes through the car itself is
 * that car's own control route, not a charger.
 */
function isWallCharger(device: HomeyDeviceLike): boolean {
  return resolveDeviceClassKey(device) === 'evcharger'
    && resolveChargingCurrentAdapter(device)?.scope.kind !== 'vehicle';
}

/**
 * A charger with standing authority takes precedence over controls on a car it
 * can serve. An unassigned charger can serve any car. A selection of other cars
 * permits the two control routes to serve separate vehicles.
 */
export function resolveVehicleControlHold(
  car: HomeyDeviceLike,
  setup: ChargingCurrentSetup,
  flows: ReadonlyMap<string, string>,
  devices: readonly HomeyDeviceLike[],
  settings: Pick<DeviceControlSettings,
    'isManaged' | 'isControllable' | 'deviceStartPolicies' | 'getEvCarAssociationCarIds'>,
): string | undefined {
  if (!isEvCarDeviceClass(car) || setup.confirmation !== 'vehicle') return undefined;
  if (flows.size > 0) return 'A Homey Flow controls this car';
  if (setup.method !== 'built_in') return 'Select built-in current control for this car';
  const charger = devices.find((candidate) => {
    if (!isWallCharger(candidate) || !hasVehicleChargingGrant(settings, candidate)) return false;
    const selected = settings.getEvCarAssociationCarIds(candidate.id);
    return selected.length === 0 || selected.includes(car.id);
  });
  return charger ? `PELS controls charging through ${charger.name}` : undefined;
}

export function hasVehicleChargingGrant(
  settings: Pick<DeviceControlSettings, 'isManaged' | 'isControllable' | 'deviceStartPolicies'>,
  device: HomeyDeviceLike,
): boolean {
  const policy = resolveDeviceStartPolicy(settings.deviceStartPolicies, device.id);
  return settings.isManaged(device.id) && hasStandingCommandGrant(true, settings.isControllable(device.id), policy);
}

export function withVehicleControlHold(snapshot: TransportDeviceSnapshot, reasonText: string): TransportDeviceSnapshot {
  if (!snapshot.controlAdapter) return snapshot;
  return { ...snapshot, available: false, measuredPowerKw: 0, controlAdapter: {
    ...snapshot.controlAdapter, unavailableStatus: { kind: 'manual', factText: null, reasonText },
  } };
}
