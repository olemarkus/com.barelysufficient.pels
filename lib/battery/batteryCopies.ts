import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { HomeBatteryControlCapability } from '../../packages/contracts/src/types';

/**
 * The batteries of `devices` whose power counts for the home. A Bluetooth or
 * cloud copy (`controlled_through_local_device`, the battery owner's
 * `readControlCapability`) repeats the flow its local device reports, often
 * late, so it is left out while a battery in the home reports through its own
 * device. Nothing pairs a copy with its local device: a home whose only
 * battery readings come from copies keeps them, as they are its only reading.
 */
export function countedBatteries<T extends Pick<DeviceSurfaces, 'id' | 'batteryPower'>>(
  devices: readonly T[],
  readControlCapability: (deviceId: string) => HomeBatteryControlCapability | 'not_battery',
): T[] {
  const isCopy = (device: T): boolean => readControlCapability(device.id) === 'controlled_through_local_device';
  const ownReading = devices.some((device) => !isCopy(device) && device.batteryPower !== undefined);
  return ownReading ? devices.filter((device) => !isCopy(device)) : [...devices];
}
