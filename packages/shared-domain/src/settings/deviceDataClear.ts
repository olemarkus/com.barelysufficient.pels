import { isUnknownRecord } from '../recordGuards';

/** An explicit request to clear everything PELS holds for some devices; the runtime does it. */
export const DEVICE_DATA_CLEAR_REQUEST = 'device_data_clear_request';

/** `?deviceData=stored` on the devices read: the devices PELS holds data for, and the last clear's outcome. */
export const DEVICE_DATA_QUERY_PARAM = 'deviceData';
export const DEVICE_DATA_QUERY_STORED = 'stored';

export type DeviceDataClearRequest = { id: string; deviceIds: string[] };

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readDeviceDataClearRequest(raw: unknown): DeviceDataClearRequest | null {
  if (!isUnknownRecord(raw) || typeof raw.id !== 'string' || !REQUEST_ID.test(raw.id)) return null;
  const { deviceIds } = raw;
  if (!Array.isArray(deviceIds) || deviceIds.length === 0) return null;
  return deviceIds.every((id): id is string => typeof id === 'string' && id.trim().length > 0)
    ? { id: raw.id, deviceIds } : null;
}
