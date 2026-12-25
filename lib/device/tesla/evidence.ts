import { teslaDriver } from './identity';
import type { HomeyDeviceLike } from '../../utils/types';
import { toCapabilityTimestampMs } from '../managerControl';

import { distanceM, HOME_RADIUS_M, readCoordinates, type Coordinates } from '../deviceCoordinates';
import { resolvePresenceAt } from '../carPresence';
import type { CarPresence } from '../deviceAdapter';
/** The hub's home coordinates; none until the first location read is accepted, so home authorization fails closed. */
export type HomeLocation = { coordinates(): Coordinates | undefined };

/** The check that kept a Tesla battery out of a home charging session, for the log and nothing else. */
export type TeslaHomeCheck =
  | 'no_vehicle_id' | 'battery_unavailable' | 'not_connected_state' | 'no_ac_cable' | 'dc_charging'
  | 'no_location_device' | 'multiple_location_devices' | 'no_car_device' | 'multiple_car_devices'
  | 'car_unavailable' | 'car_not_online' | 'car_moving' | 'car_in_gear'
  | 'location_unavailable' | 'no_car_coordinates' | 'no_home_coordinates'
  | 'coordinates_undated' | 'coordinates_in_future';

/**
 * Why a battery is or is not in a home session. Carries a distance from home, never a position.
 * `home_without_location`: the vehicle has no Location & navigation device in Homey's full
 * device list, so the session rests on the car and charging checks alone.
 */
export type TeslaHomeEvidence =
  | { kind: 'home' }
  | { kind: 'home_without_location' }
  | { kind: 'failed'; check: TeslaHomeCheck }
  | { kind: 'too_far'; distanceFromHomeM: number };

function failed(check: TeslaHomeCheck): TeslaHomeEvidence {
  return { kind: 'failed', check };
}

/**
 * Called only for a car whose battery reports a connected AC cable, which a
 * Tesla cannot drive with. The app sets the shift state from a Fleet API poll
 * only; a car followed by telemetry can leave it unreported. An unreported
 * shift state therefore does not block home evidence, while a reported R, N
 * or D does.
 */
function stationaryOnlineCarFailure(car: HomeyDeviceLike, battery: HomeyDeviceLike): TeslaHomeCheck | undefined {
  if (car.available === false) return 'car_unavailable';
  const caps = car.capabilitiesObj;
  if (!reachableCarState(caps?.car_state?.value) && !chargesSinceCarState(battery, car)) return 'car_not_online';
  if (caps.measure_car_drive_speed?.value !== 0) return 'car_moving';
  const shift = caps.car_shift_state?.value;
  return shift === 'P' || shift === '' || shift == null ? undefined : 'car_in_gear';
}

/**
 * An asleep car is still parked where it fell asleep: it cannot drive or be
 * unplugged without waking, and the Tesla app wakes it to send a command. Its
 * sleep is silence, not a contrary observation, so it keeps the session and a
 * deferred start can still reach it. Offline (no connection to Tesla) and a
 * rate-limited app cannot take a command.
 */
function reachableCarState(state: unknown): boolean {
  return state === 'online' || state === 'asleep';
}

/**
 * The car state comes from the app's own poll of the car, which slows down
 * while the car sleeps, and the battery's charging state arrives apart from it.
 * A car that woke and started charging can therefore still read asleep or
 * offline for minutes. A `Charging` report newer than that state is the
 * contrary observation: the car is awake. An older one proves nothing, because
 * it may be the last report from before the car went quiet.
 */
function chargesSinceCarState(battery: HomeyDeviceLike, car: HomeyDeviceLike): boolean {
  const chargingState = battery.capabilitiesObj?.charging_state;
  if (chargingState?.value !== 'Charging') return false;
  const chargingAt = toCapabilityTimestampMs(chargingState.lastUpdated);
  const carStateAt = toCapabilityTimestampMs(car.capabilitiesObj?.car_state?.lastUpdated);
  return chargingAt !== undefined && carStateAt !== undefined && chargingAt > carStateAt;
}

function connectedAcBatteryFailure(battery: HomeyDeviceLike): TeslaHomeCheck | undefined {
  if (battery.available === false) return 'battery_unavailable';
  const caps = battery.capabilitiesObj;
  if (!['Starting', 'Charging', 'Stopped'].includes(String(caps?.charging_state?.value))) return 'not_connected_state';
  if (!['IEC', 'SAE', 'GB_AC'].includes(String(caps?.charging_port_cable?.value))) return 'no_ac_cable';
  const dc = caps?.measure_charge_power_dc?.value;
  return dc == null || dc === 0 ? undefined : 'dc_charging';
}

/**
 * A dated, not future, coordinate pair within 100 m of home. Its age is no
 * evidence: Homey re-dates a coordinate only when it changes, so a parked car
 * keeps the date it arrived with.
 */
function locationEvidence(location: HomeyDeviceLike, home: HomeLocation): TeslaHomeEvidence {
  if (location.available === false) return failed('location_unavailable');
  const latitude = location.capabilitiesObj?.measure_location_latitude;
  const longitude = location.capabilitiesObj?.measure_location_longitude;
  const point = readCoordinates(latitude?.value, longitude?.value);
  if (!point) return failed('no_car_coordinates');
  const homePoint = home.coordinates();
  if (!homePoint) return failed('no_home_coordinates');
  const distance = distanceM(point, homePoint);
  if (distance > HOME_RADIUS_M) return { kind: 'too_far', distanceFromHomeM: Math.round(distance) };
  const latitudeAt = toCapabilityTimestampMs(latitude?.lastUpdated);
  const longitudeAt = toCapabilityTimestampMs(longitude?.lastUpdated);
  if (latitudeAt === undefined || longitudeAt === undefined) return failed('coordinates_undated');
  return latitudeAt <= Date.now() && longitudeAt <= Date.now()
    ? { kind: 'home' } : failed('coordinates_in_future');
}

function soleCompanion(
  siblings: readonly HomeyDeviceLike[],
  driver: 'location' | 'car',
): HomeyDeviceLike | 'none' | 'multiple' {
  const matches = siblings.filter((device) => teslaDriver(device) === driver);
  if (matches.length === 0) return 'none';
  return matches.length === 1 ? matches[0]! : 'multiple';
}

/**
 * Whether the vendor observations show a stationary AC session at home, or the first check that failed.
 *
 * `inventoryRead`: whether `devices` holds a full device list read since the last trust gap. Only
 * then is a missing Location & navigation device known to be unpaired rather than not read yet; a
 * vehicle without one is then admitted on its car and charging checks, which rule out DC and
 * driving but not an AC charger away from home.
 */
export function resolveTeslaHomeEvidence(
  battery: HomeyDeviceLike,
  devices: readonly HomeyDeviceLike[],
  home: HomeLocation,
  inventoryRead: boolean,
): TeslaHomeEvidence {
  const vehicleId = battery.data?.id;
  if (!vehicleId) return failed('no_vehicle_id');
  const batteryFailure = connectedAcBatteryFailure(battery);
  if (batteryFailure) return failed(batteryFailure);
  const siblings = devices.filter((device) => device.data?.id === vehicleId);
  const location = soleCompanion(siblings, 'location');
  if (location === 'none' && !inventoryRead) return failed('no_location_device');
  if (location === 'multiple') return failed('multiple_location_devices');
  const car = soleCompanion(siblings, 'car');
  if (car === 'none') return failed('no_car_device');
  if (car === 'multiple') return failed('multiple_car_devices');
  const carFailure = stationaryOnlineCarFailure(car, battery);
  if (carFailure) return failed(carFailure);
  return location === 'none' ? { kind: 'home_without_location' } : locationEvidence(location, home);
}

/** Whether the vehicle of `battery` has no Location & navigation device among `devices`. */
export function lacksTeslaLocationDevice(battery: HomeyDeviceLike, devices: readonly HomeyDeviceLike[]): boolean {
  const vehicleId = battery.data?.id;
  if (!vehicleId) return false;
  return soleCompanion(devices.filter((device) => device.data?.id === vehicleId), 'location') === 'none';
}

/**
 * Where the vehicle of `car` is, from its sole Location & navigation device; unknown without one,
 * while it is unavailable, without coordinates or without the hub's location.
 */
export function resolveTeslaCarPresence(
  car: HomeyDeviceLike,
  devices: readonly HomeyDeviceLike[],
  home: HomeLocation,
): CarPresence | undefined {
  const vehicleId = car.data?.id;
  if (!vehicleId || teslaDriver(car) === undefined) return undefined;
  const location = soleCompanion(devices.filter((device) => device.data?.id === vehicleId), 'location');
  if (typeof location === 'string' || location.available === false) return undefined;
  const caps = location.capabilitiesObj;
  const point = readCoordinates(caps?.measure_location_latitude?.value, caps?.measure_location_longitude?.value);
  const homePoint = home.coordinates();
  return point && homePoint ? resolvePresenceAt(point, homePoint) : undefined;
}
