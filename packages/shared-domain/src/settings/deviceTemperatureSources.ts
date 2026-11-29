import { isUnknownRecord } from '../recordGuards';

/**
 * Device ID to the ID of the temperature sensor PELS reads for it. A device
 * with an entry is an on/off load PELS runs as a thermostat on the sensor's
 * reading. One sensor may serve several devices, but a device that has a
 * sensor is never itself a sensor for another.
 */
export type DeviceTemperatureSources = Readonly<Record<string, string>>;

export function readDeviceTemperatureSources(value: unknown): DeviceTemperatureSources | undefined {
  if (!isUnknownRecord(value)) return undefined;
  const entries = Object.entries(value);
  if (!entries.every(([device, sensor]) => device.trim().length > 0
    && typeof sensor === 'string' && sensor.trim().length > 0
    && sensor !== device && !Object.hasOwn(value, sensor))) return undefined;
  return Object.fromEntries(entries) as DeviceTemperatureSources;
}
