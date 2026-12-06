export type Coordinates = { latitude: number; longitude: number };
export function readCoordinates(latitude: unknown, longitude: unknown): Coordinates | undefined {
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90) return undefined;
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return undefined;
  return { latitude, longitude };
}

/** How far from the hub a vehicle still counts as at home. */
export const HOME_RADIUS_M = 100;

/** Great-circle distance in metres. */
export function distanceM(point: Coordinates, home: Coordinates): number {
  const radians = Math.PI / 180;
  const a = Math.sin((point.latitude - home.latitude) * radians / 2) ** 2
    + Math.cos(point.latitude * radians) * Math.cos(home.latitude * radians)
    * Math.sin((point.longitude - home.longitude) * radians / 2) ** 2;
  const boundedA = Math.min(1, Math.max(0, a));
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(boundedA), Math.sqrt(1 - boundedA));
}
