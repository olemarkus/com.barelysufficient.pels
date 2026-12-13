import type { RawHomeyDeviceLike } from '../utils/types';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { isPlausibleOutdoorTemperature } from './weatherHistory';
import { resolveHomeyHttpStatusCode } from '../utils/homeyHttpStatusError';

/**
 * Extracts the current temperature from a raw Homey device payload. Looks up
 * the BARE `measure_temperature` capability only — weather devices (e.g. the
 * yr.no `myr` driver) also expose sub-capabilities like
 * `measure_temperature.feels_like` and `measure_temperature.min_next_6_hours`,
 * which are distinct `capabilitiesObj` keys and must not be confused with the
 * actual outdoor reading.
 *
 * Deliberately ignores the capability's `lastUpdated`: Homey only bumps it on
 * value CHANGE, so it says nothing about read validity (a flat temperature
 * plateau is still a fresh, trusted reading). Callers track their own
 * read-success time for staleness.
 */
export function readDeviceTemperature(device: RawHomeyDeviceLike): number | undefined {
  // Transport types promise an object, but a transiently missing device can
  // surface as null/undefined at runtime — fail clean, not with a TypeError.
  if (!isUnknownRecord(device)) return undefined;
  const capabilities = device.capabilitiesObj;
  if (!isUnknownRecord(capabilities)) return undefined;
  const capability = capabilities['measure_temperature'];
  if (!isUnknownRecord(capability)) return undefined;
  const value = capability.value;
  if (!isPlausibleOutdoorTemperature(value)) return undefined;
  return value;
}

/**
 * Homey's answer to an on-demand read of a weather device. `removed` is Homey
 * saying no device has that id (HTTP 404): the owner deleted it or re-paired
 * it under a new id, so no retry brings it back. `failed` is any other failed
 * read, which a later read can recover from. A device that answers is `found`,
 * with whichever of its name and plausible outdoor temperature it reports.
 */
export type WeatherDeviceLookup =
  | { kind: 'found'; name?: string; temperatureC?: number }
  | { kind: 'removed' }
  | { kind: 'failed' };

/** Homey answers a read of a device id it does not have with HTTP 404. */
export const isWeatherDeviceRemovedError = (error: unknown): boolean => (
  resolveHomeyHttpStatusCode(error) === 404
);

export async function lookUpWeatherDevice(
  readDevice: (deviceId: string) => Promise<RawHomeyDeviceLike>,
  deviceId: string,
): Promise<WeatherDeviceLookup> {
  try {
    const device = await readDevice(deviceId);
    const name = isUnknownRecord(device) && typeof device.name === 'string' ? device.name : undefined;
    const temperatureC = readDeviceTemperature(device);
    return {
      kind: 'found',
      ...(name !== undefined ? { name } : {}),
      ...(temperatureC !== undefined ? { temperatureC } : {}),
    };
  } catch (error) {
    return isWeatherDeviceRemovedError(error) ? { kind: 'removed' } : { kind: 'failed' };
  }
}
