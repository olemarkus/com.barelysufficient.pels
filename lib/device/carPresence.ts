/**
 * Whether a car is at home, as the car's own app reports it. Integration
 * adapters project their app's at-home flag or coordinates onto the PELS-owned
 * capabilities below (`DeviceAdapter.projectRead`); the EV car link reads them
 * (`evCarLinkLocation.ts`). See `notes/ev-car-link/README.md` § "Location evidence".
 */
import type { CarCapabilityBinding } from './carCapabilityProjection';
import { distanceM, HOME_RADIUS_M, type Coordinates } from './deviceCoordinates';

/** Where a car is. No value is unknown: the car reports neither, or PELS has no home to compare with. */
export type CarPresence = 'home' | 'away';

export const CAR_AT_HOME_CAPABILITY_ID = 'pels_car_at_home';
export const CAR_LATITUDE_CAPABILITY_ID = 'pels_car_latitude';
export const CAR_LONGITUDE_CAPABILITY_ID = 'pels_car_longitude';

export const isCarLatitude = (value: unknown): value is number => (
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 90
);

export const isCarLongitude = (value: unknown): value is number => (
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 180
);

const asBoolean = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

/** An app that says whether the car is at home. */
export const carHomeFlagBinding = (capabilityId: string): CarCapabilityBinding => ({
  sourceId: capabilityId, targetId: CAR_AT_HOME_CAPABILITY_ID, toValue: asBoolean,
});

/** An app that reports the car's position. */
export const carCoordinateBindings = (latitudeId: string, longitudeId: string): CarCapabilityBinding[] => [
  {
    sourceId: latitudeId, targetId: CAR_LATITUDE_CAPABILITY_ID,
    toValue: (value) => (isCarLatitude(value) ? value : undefined),
  },
  {
    sourceId: longitudeId, targetId: CAR_LONGITUDE_CAPABILITY_ID,
    toValue: (value) => (isCarLongitude(value) ? value : undefined),
  },
];

/**
 * Home within {@link HOME_RADIUS_M} of the hub. A position of exactly 0, 0 is an
 * app that has no fix yet, not a car in the Gulf of Guinea.
 */
export const resolvePresenceAt = (point: Coordinates, home: Coordinates): CarPresence | undefined => {
  if (point.latitude === 0 && point.longitude === 0) return undefined;
  return distanceM(point, home) <= HOME_RADIUS_M ? 'home' : 'away';
};
