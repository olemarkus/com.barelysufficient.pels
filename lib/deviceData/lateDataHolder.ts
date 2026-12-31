import type { DeviceDataHolder } from '../ports/deviceDataHolder';

/** The holder of an owner that exists only while the app runs; without it the store cannot be read. */
export const createLateDataHolder = (
  name: string, getHolder: () => Omit<DeviceDataHolder, 'name'> | undefined,
): DeviceDataHolder => ({
  name,
  deviceIds: () => getHolder()?.deviceIds() ?? null,
  clear: (ids) => getHolder()?.clear(ids) ?? false,
});
