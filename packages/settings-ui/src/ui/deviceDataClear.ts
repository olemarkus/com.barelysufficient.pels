import type {
  SettingsUiStoredDeviceDataPayload, StoredDevice, StoredDeviceDataRead,
} from '../../../contracts/src/storedDeviceData.ts';
import { SETTINGS_UI_DEVICES_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import {
  DEVICE_DATA_CLEAR_REQUEST, DEVICE_DATA_QUERY_PARAM, DEVICE_DATA_QUERY_STORED, type DeviceDataClearRequest,
} from '../../../shared-domain/src/settings/deviceDataClear.ts';
import { callApi, getHomeyTimezone, setSetting, sleep } from './homey.ts';
import { createRequestId } from './requestId.ts';

/**
 * The page's side of "Clear device data". The runtime knows what it holds for
 * each device and clears it; the page lists those devices, asks for a clear and
 * waits for its outcome.
 */

const STORED_DEVICE_DATA_URI = `${SETTINGS_UI_DEVICES_PATH}?${DEVICE_DATA_QUERY_PARAM}=${DEVICE_DATA_QUERY_STORED}`;
const POLL_INTERVAL_MS = 1000;
const CLEAR_WAIT_MS = 60_000;
const READ_WAIT_MS = 20_000;

/** Undefined once the wait is over: Homey may never answer a call. */
const within = async <T>(waitMs: number, work: Promise<T>): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const readStoredDeviceData = async (): Promise<StoredDeviceDataRead> => {
  const payload = await callApi<SettingsUiStoredDeviceDataPayload>('GET', STORED_DEVICE_DATA_URI);
  if (!payload.storedDeviceData) throw new Error('PELS is starting. Try again in a moment.');
  return payload.storedDeviceData;
};

/** The devices PELS holds data for, those Homey no longer has included. */
export const readStoredDevices = async (): Promise<StoredDevice[]> => {
  const read = await within(READ_WAIT_MS, readStoredDeviceData());
  if (!read) throw new Error('Homey did not answer. Try again in a moment.');
  return read.devices;
};

const formatDay = (atMs: number): string => new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'long', timeZone: getHomeyTimezone() ?? undefined,
}).format(new Date(atMs));

export const storedDeviceLabel = ({ deviceId, name, presence }: StoredDevice): string => {
  const label = name === undefined ? `Unknown device (${deviceId})` : formatDisplayDeviceName(name);
  if (presence.state === 'listed') return label;
  return presence.sinceMs === undefined
    ? `${label}, not in Homey` : `${label}, not in Homey since ${formatDay(presence.sinceMs)}`;
};

/** The devices still held once the runtime is done with the request, or undefined past the deadline. */
const waitForClear = async (requestId: string, deadline: number): Promise<StoredDevice[] | undefined> => {
  while (Date.now() < deadline) {
    // A read that fails says nothing about the clear: ask again.
    const read = await readStoredDeviceData().catch(() => undefined);
    if (read && read.clear.state !== 'idle' && read.clear.requestId === requestId) {
      if (read.clear.state === 'done') return read.devices;
      if (read.clear.state === 'failed') throw new Error('PELS could not clear everything. Try again.');
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return undefined;
};

/** Resolves with the devices still held once the runtime has cleared everything it holds for these. */
export const clearDeviceData = async (deviceIds: string[]): Promise<StoredDevice[]> => {
  const request: DeviceDataClearRequest = { id: createRequestId(), deviceIds };
  const deadline = Date.now() + CLEAR_WAIT_MS;
  const cleared = setSetting(DEVICE_DATA_CLEAR_REQUEST, request).then(() => waitForClear(request.id, deadline));
  const devices = await within(CLEAR_WAIT_MS, cleared);
  if (devices) return devices;
  throw new Error('PELS has not confirmed the clearing yet. Reopen this page to check the device list.');
};
