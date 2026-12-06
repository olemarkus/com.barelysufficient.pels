/**
 * Where a car is, as the car link reads it, and the two rules that read it: a
 * car away from home pairs with no charger here, and a charger left without a
 * car takes the one plugged-in car at home when every other plugged-in car is
 * away. Design of record: `notes/ev-car-link/README.md` § "Location evidence".
 *
 * Integration adapters project a car app's at-home flag or coordinates onto the
 * PELS-owned capabilities in `carPresence.ts`; this module keeps the latest of
 * each, dated per capability, and never ages one out: a parked car's position
 * does not change, so Homey keeps the date it arrived with.
 */
import {
    CAR_AT_HOME_CAPABILITY_ID, CAR_LATITUDE_CAPABILITY_ID, CAR_LONGITUDE_CAPABILITY_ID,
    isCarLatitude, isCarLongitude, resolvePresenceAt, type CarPresence,
} from './carPresence';
import type { Coordinates } from './deviceCoordinates';
import type { CapabilityValue, HomeyDeviceLike } from '../utils/types';
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import { isEvPlugStateConnected } from '../../packages/shared-domain/src/evPlugState';
import { admitsCar, type EvCarLinkChargerView } from './evCarLinkChargerView';

/** The hub's position and the integration companions that can place a car; read at decision time. */
export type CarLocationSource = {
    homeCoordinates(): Coordinates | undefined;
    /** Where a car is, as a companion device of its integration reports (`DeviceAdapterSession.carPresence`). */
    companionCarPresence(carDeviceId: string): CarPresence | undefined;
};

type Dated<T> = { value: T; atMs: number };

/** Each field is absent until the car's app has reported a valid value for it. */
export type CarLocation = {
    atHome?: Dated<boolean>;
    latitude?: Dated<number>;
    longitude?: Dated<number>;
};

type LocationField = keyof CarLocation;

const FIELDS: ReadonlyArray<{ field: LocationField; capabilityId: string; accepts: (value: unknown) => boolean }> = [
    { field: 'atHome', capabilityId: CAR_AT_HOME_CAPABILITY_ID, accepts: (value) => typeof value === 'boolean' },
    { field: 'latitude', capabilityId: CAR_LATITUDE_CAPABILITY_ID, accepts: isCarLatitude },
    { field: 'longitude', capabilityId: CAR_LONGITUDE_CAPABILITY_ID, accepts: isCarLongitude },
];

const withField = (location: CarLocation, field: LocationField, next: Dated<unknown>): CarLocation => (
    { ...location, [field]: next }
);

/** The valid location capabilities of one car read, each dated by `dateOf`. */
export const readCarLocation = (
    capabilities: HomeyDeviceLike['capabilitiesObj'],
    dateOf: (capability: CapabilityValue<unknown>) => number,
): CarLocation => Object.fromEntries(FIELDS.flatMap(({ field, capabilityId, accepts }) => {
    const capability = capabilities[capabilityId];
    return capability && accepts(capability.value)
        ? [[field, { value: capability.value, atMs: dateOf(capability) }]] : [];
}));

/** Per capability, the newer reading wins; a missing one keeps what is held. */
export const mergeCarLocation = (held: CarLocation | undefined, next: CarLocation): CarLocation => (
    Object.fromEntries(FIELDS.flatMap(({ field }) => {
        const incoming = next[field];
        const current = held?.[field];
        const kept = incoming && (!current || incoming.atMs >= current.atMs) ? incoming : current;
        return kept ? [[field, kept]] : [];
    }))
);

/**
 * One realtime location report applied over `held`; `null` when it is not a
 * location capability, not a valid value, or not newer than what is held. An
 * unchanged value still moves its date forward.
 */
export const applyCarLocationReport = (
    held: CarLocation | undefined,
    capabilityId: string,
    value: unknown,
    atMs: number,
): CarLocation | null => {
    const entry = FIELDS.find((candidate) => candidate.capabilityId === capabilityId);
    if (!entry || !entry.accepts(value)) return null;
    const current = held?.[entry.field];
    // A repeat still advances the date, so an older read cannot roll the value back.
    if (current && atMs <= current.atMs) return null;
    return withField(held ?? {}, entry.field, { value, atMs });
};

/**
 * Where the car is: its app's at-home flag first, then its coordinates against
 * the hub's, then a companion device; `undefined` when none of them can tell.
 */
export const resolveCarPresence = (
    location: CarLocation | undefined,
    home: Coordinates | undefined,
    companion: CarPresence | undefined,
): CarPresence | undefined => {
    if (location?.atHome) return location.atHome.value ? 'home' : 'away';
    const { latitude, longitude } = location ?? {};
    if (latitude && longitude && home) {
        const presence = resolvePresenceAt({ latitude: latitude.value, longitude: longitude.value }, home);
        if (presence) return presence;
    }
    return companion;
};

/**
 * The car a charger left without one may take on location alone, or `undefined`.
 *
 * `connectedCarIds`: the plugged-in cars, without those a final link at another
 * plugged-in charger holds. Exactly one may report home, and every other one must
 * report away: one whose location is unknown could be the car on this charger.
 * The car must be one this charger admits, held at no other charger (a provisional
 * link or a confirmation included), and no other plugged-in charger that admits
 * it may be waiting for a car, since it could be on that one.
 */
export const pickCarAtHome = (
    connectedCarIds: readonly string[],
    presenceOf: (carId: string) => CarPresence | undefined,
    admits: (carId: string) => boolean,
    isHeldElsewhere: (carId: string) => boolean,
    isWaitedForElsewhere: (carId: string) => boolean,
): string | undefined => {
    const [carId, ...others] = connectedCarIds.filter((car) => presenceOf(car) === 'home');
    if (carId === undefined || others.length > 0) return undefined;
    if (connectedCarIds.some((other) => other !== carId && presenceOf(other) !== 'away')) return undefined;
    if (!admits(carId) || isHeldElsewhere(carId) || isWaitedForElsewhere(carId)) return undefined;
    return carId;
};

/**
 * Whether `charger` is plugged in with no car yet and could take `carId`: it
 * admits the car and holds neither a link nor a confirmation.
 */
export const isWaitingForCar = (
    charger: EvCarLinkChargerView,
    carId: string,
    activeLinks: ReadonlyMap<string, unknown>,
    snapshot: EvCarLinkSnapshot,
): boolean => isEvPlugStateConnected(charger.evChargingState) && admitsCar(charger, carId)
    && !activeLinks.has(charger.id) && snapshot.sessions[charger.id]?.confirmed !== true;
