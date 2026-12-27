import type { EvChargingState } from '../../packages/contracts/src/types';
import { isEvChargingState, isEvPlugStateConnected } from '../../packages/shared-domain/src/evPlugState';
import type { HomeyDeviceLike } from '../utils/types';
import type { CarCapabilityProjection } from './carCapabilityProjection';
import { isEvCarDeviceClass } from './evCarDeviceClass';
import { toCapabilityTimestampMs } from './managerControl';

const STANDARD_STATE = 'ev_charging_state';

type CapabilityEntry = HomeyDeviceLike['capabilitiesObj'][string];

/**
 * A car whose app may publish it under another class and keep its plug state
 * as two booleans: the cable is plugged in (`pluggedId`), and the car is
 * charging (`chargingId`). PELS reads it as a Homey `car` with the standard
 * `ev_charging_state` the EV car link reads (`notes/ev-car-link/README.md`
 * § "Capability contract"). A device that declares the standard state itself
 * keeps it as its app reports it, and one that declares neither is read as its
 * app presents it.
 */
export type CarPlugStateProjection = CarCapabilityProjection & {
  /** The device under the class PELS reads it as (`DeviceAdapter.identity`). */
  identity(device: HomeyDeviceLike): HomeyDeviceLike;
};

/**
 * The plug state the two booleans of a whole-device read say, and the readings
 * it rests on. Charging implies plugged in; otherwise the cable settles the
 * state, and an unreadable cable leaves it without a value.
 */
function readPlugState(
  plugged: CapabilityEntry, charging: CapabilityEntry,
): { value: EvChargingState | undefined; evidence: readonly CapabilityEntry[] } {
  if (charging?.value === true) return { value: 'plugged_in_charging', evidence: [charging] };
  const evidence = charging?.value === false ? [plugged, charging] : [plugged];
  if (plugged?.value === false) return { value: 'plugged_out', evidence };
  if (plugged?.value === true) return { value: 'plugged_in', evidence };
  return { value: undefined, evidence };
}

/** The newest date of these readings, or none when one is undated: the read contract then withholds the field. */
function newestStamp(evidence: readonly CapabilityEntry[]): NonNullable<CapabilityEntry>['lastUpdated'] {
  let newest: { atMs: number; stamp: NonNullable<CapabilityEntry>['lastUpdated'] } | undefined;
  for (const entry of evidence) {
    const atMs = toCapabilityTimestampMs(entry?.lastUpdated);
    if (atMs === undefined) return undefined;
    if (!newest || atMs > newest.atMs) newest = { atMs, stamp: entry?.lastUpdated };
  }
  return newest?.stamp;
}

/**
 * The plug state a live report of one boolean says, from the plug state PELS
 * last accepted. The sibling boolean's own reports move that state, so the
 * read's copy of the sibling is not current and is not consulted.
 */
function routePlugState(
  isPlugged: boolean, value: unknown, accepted: EvChargingState | undefined,
): EvChargingState | undefined {
  if (typeof value !== 'boolean') return undefined;
  if (isPlugged) {
    if (!value) return 'plugged_out';
    return accepted === 'plugged_in_charging' ? 'plugged_in_charging' : 'plugged_in';
  }
  if (value) return 'plugged_in_charging';
  if (accepted === undefined) return undefined;
  return isEvPlugStateConnected(accepted) ? 'plugged_in' : 'plugged_out';
}

/**
 * Read the two booleans as the standard plug state, composed with the car's
 * other projected capabilities (`car`, such as its location), which apply to
 * every device read as a car. A projected read replaces the two booleans with
 * the standard state, so a live report of a boolean the accepted read no longer
 * declares is routed onto that state, and one the read still declares belongs
 * to a device that reports the standard state itself.
 */
export function presentCarWithPlugState(
  pluggedId: string, chargingId: string, car: CarCapabilityProjection,
): CarPlugStateProjection {
  const declaresBooleans = (device: HomeyDeviceLike): boolean => (
    device.capabilities.includes(pluggedId) && device.capabilities.includes(chargingId)
  );
  const presentsAsCar = (device: HomeyDeviceLike): boolean => (
    device.capabilities.includes(STANDARD_STATE) || declaresBooleans(device)
  );
  return {
    identity: (device) => (presentsAsCar(device) ? { ...device, class: 'car' } : device),
    project(device) {
      if (device.capabilities.includes(STANDARD_STATE)) return car.project({ ...device, class: 'car' });
      if (!declaresBooleans(device)) return isEvCarDeviceClass(device) ? car.project(device) : device;
      const { [pluggedId]: plugged, [chargingId]: charging, ...others } = device.capabilitiesObj;
      const state = readPlugState(plugged, charging);
      return car.project({
        ...device,
        class: 'car',
        capabilities: [
          ...device.capabilities.filter((id) => id !== pluggedId && id !== chargingId), STANDARD_STATE,
        ],
        capabilitiesObj: {
          ...others,
          [STANDARD_STATE]: {
            id: STANDARD_STATE, setable: false, value: state.value, lastUpdated: newestStamp(state.evidence),
          },
        },
      });
    },
    route(device, capabilityId, value) {
      if (!isEvCarDeviceClass(device)) return { deviceId: device.id, capabilityId, value };
      const isPlugged = capabilityId === pluggedId;
      if ((!isPlugged && capabilityId !== chargingId) || device.capabilities.includes(capabilityId)) {
        return car.route(device, capabilityId, value);
      }
      const accepted = device.capabilitiesObj[STANDARD_STATE]?.value;
      return {
        deviceId: device.id,
        capabilityId: STANDARD_STATE,
        value: routePlugState(isPlugged, value, isEvChargingState(accepted) ? accepted : undefined),
      };
    },
  };
}
