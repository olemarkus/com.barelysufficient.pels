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

const readStoredDeviceData = async (): Promise<StoredDeviceDataRead> => {
  const payload = await callApi<SettingsUiStoredDeviceDataPayload>('GET', STORED_DEVICE_DATA_URI);
  if (!payload.storedDeviceData) throw new Error('PELS is starting. Try again in a moment.');
  return payload.storedDeviceData;
};

/** The devices PELS holds data for, those Homey no longer has included. */
export const readStoredDevices = async (): Promise<StoredDevice[]> => (await readStoredDeviceData()).devices;

const formatDay = (atMs: number): string => new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'long', timeZone: getHomeyTimezone() ?? undefined,
}).format(new Date(atMs));

export const storedDeviceLabel = ({ deviceId, name, presence }: StoredDevice): string => {
  if (name === undefined) return `Unknown device (${deviceId})`;
  const label = formatDisplayDeviceName(name);
  if (presence.state === 'listed') return label;
  return presence.sinceMs === undefined
    ? `${label}, not in Homey` : `${label}, not in Homey since ${formatDay(presence.sinceMs)}`;
};

/** Resolves once the runtime has cleared everything it holds for the devices. */
export const clearDeviceData = async (deviceIds: string[]): Promise<void> => {
  const request: DeviceDataClearRequest = { id: createRequestId(), deviceIds };
  await setSetting(DEVICE_DATA_CLEAR_REQUEST, request);
  const deadline = Date.now() + CLEAR_WAIT_MS;
  while (Date.now() < deadline) {
    const { clear } = await readStoredDeviceData();
    if (clear.state !== 'idle' && clear.requestId === request.id) {
      if (clear.state === 'done') return;
      if (clear.state === 'failed') throw new Error('PELS could not clear everything. Try again.');
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('PELS has not confirmed the clearing yet. Reopen this page to check the device list.');
};
