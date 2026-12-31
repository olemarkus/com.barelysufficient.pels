import { createSelectOption } from './materialSelectOption.ts';
import {
  advancedDeviceClearButton,
  advancedDeviceClearMissingButton,
  advancedDeviceLoadError,
  advancedDeviceSelect,
  advancedApiDeviceSelect,
  advancedApiDeviceRefreshButton,
  advancedApiDeviceLogButton,
} from './dom.ts';
import { callApi } from './homey.ts';
import { showToast, showToastError } from './toast.ts';
import { logSettingsError } from './logging.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import type { StoredDevice } from '../../../contracts/src/storedDeviceData.ts';
import { clearDeviceData, readStoredDevices, storedDeviceLabel } from './deviceDataClear.ts';

type HomeyApiDevice = {
  id: string;
  name: string;
  class?: string;
};

export { createSelectOption } from './materialSelectOption.ts';

/** Undefined until the list has loaded. */
let storedDevices: StoredDevice[] | undefined;
/** A clear, or the read that asks which devices are missing, is running. */
let busy = false;
/** What a second tap on the bulk button clears: the missing devices its confirmation counted. */
let missingToClear: string[] | undefined;

const missingDeviceIds = (devices: StoredDevice[]): string[] => devices
  .filter(({ presence }) => presence.state === 'missing').map(({ deviceId }) => deviceId);

const renderDevicePlaceholder = (text: string) => {
  advancedDeviceSelect.replaceChildren(createSelectOption('', text, true));
  advancedDeviceSelect.value = '';
  renderClearControls();
};

const renderStoredDevices = (devices: StoredDevice[]) => {
  storedDevices = devices;
  advancedDeviceLoadError.hidden = true;
  const selected = devices.some(({ deviceId }) => deviceId === advancedDeviceSelect.value)
    ? advancedDeviceSelect.value : '';
  const options = devices
    .map((device) => ({ id: device.deviceId, label: storedDeviceLabel(device) }))
    .sort((left, right) => left.label.localeCompare(right.label));
  advancedDeviceSelect.replaceChildren(
    createSelectOption('', devices.length ? 'Select a device' : 'No device data stored', selected === ''),
    ...options.map(({ id, label }) => createSelectOption(id, label, id === selected)),
  );
  advancedDeviceSelect.value = selected;
  renderClearControls();
};

/** Read from the runtime, which knows what it holds, each time the page opens. */
const refreshStoredDevices = async (): Promise<void> => {
  if (!advancedDeviceSelect) return;
  if (!storedDevices) {
    renderDevicePlaceholder('Loading devices…');
    advancedDeviceLoadError.hidden = true;
  }
  try {
    renderStoredDevices(await readStoredDevices());
  } catch (error) {
    if (!storedDevices) {
      renderDevicePlaceholder('Could not load devices');
      advancedDeviceLoadError.hidden = false;
    }
    throw error;
  }
};

const resolveApiDeviceLabel = (device: HomeyApiDevice) => {
  const { id, name } = device;
  const className = typeof device.class === 'string' ? device.class : '';
  const parts = [`${formatDisplayDeviceName(name)} (${id})`];
  if (className) parts.push(className);
  return parts.join(' · ');
};

const renderApiDeviceOptions = (devices: HomeyApiDevice[]) => {
  if (!advancedApiDeviceSelect) return;
  advancedApiDeviceSelect.replaceChildren(
    createSelectOption('', devices.length ? 'Select a device' : 'No devices available', true),
  );
  advancedApiDeviceSelect.disabled = devices.length === 0;
  advancedApiDeviceSelect.value = '';
  if (advancedApiDeviceLogButton) {
    advancedApiDeviceLogButton.disabled = devices.length === 0;
  }

  devices
    .slice()
    .sort((a, b) => resolveApiDeviceLabel(a).localeCompare(resolveApiDeviceLabel(b)))
    .forEach((device) => {
      advancedApiDeviceSelect.appendChild(createSelectOption(device.id, resolveApiDeviceLabel(device)));
    });
};

const getMissingButtonLabel = () => (
  storedDevices
    ? `Clear devices not in Homey (${missingDeviceIds(storedDevices).length})`
    : 'Clear devices not in Homey'
);

const renderClearControls = () => {
  const devices = storedDevices ?? [];
  advancedDeviceSelect.disabled = busy || devices.length === 0;
  advancedDeviceClearButton.disabled = busy || devices.length === 0;
  advancedDeviceClearMissingButton.disabled = busy || missingDeviceIds(devices).length === 0;
  if (!busy && !missingToClear) advancedDeviceClearMissingButton.textContent = getMissingButtonLabel();
};

const setClearButtonBusy = (button: typeof advancedDeviceClearButton, isBusy: boolean) => {
  busy = isBusy;
  button.classList.toggle('is-busy', isBusy);
  renderClearControls();
};

const setApiDeviceButtonsBusy = (busy: boolean) => {
  if (advancedApiDeviceRefreshButton) {
    advancedApiDeviceRefreshButton.disabled = busy;
    advancedApiDeviceRefreshButton.classList.toggle('is-busy', busy);
    advancedApiDeviceRefreshButton.textContent = busy ? 'Loading...' : 'Refresh list';
  }
  if (advancedApiDeviceLogButton) {
    advancedApiDeviceLogButton.disabled = busy || advancedApiDeviceSelect?.disabled === true;
    advancedApiDeviceLogButton.classList.toggle('is-busy', busy);
  }
};

let apiDevicesCache: HomeyApiDevice[] = [];

const fetchHomeyApiDevices = async (): Promise<HomeyApiDevice[]> => {
  const devices = await callApi<HomeyApiDevice[] | null>('GET', '/homey_devices');
  if (!Array.isArray(devices)) return [];
  return devices.filter((device): device is HomeyApiDevice => (
    Boolean(device)
    && typeof device.id === 'string'
    && typeof device.name === 'string'
  ));
};

const refreshApiDevices = async (showSuccessToast = true) => {
  if (!advancedApiDeviceSelect) return;
  try {
    setApiDeviceButtonsBusy(true);
    const devices = await fetchHomeyApiDevices();
    apiDevicesCache = devices;
    renderApiDeviceOptions(devices);
    if (showSuccessToast) {
      await showToast(`Loaded ${devices.length} devices from Homey.`, 'ok');
    }
  } catch (error) {
    await logSettingsError('Failed to load Homey devices', error, 'advancedDeviceLog');
    await showToastError(error, 'Failed to load Homey devices.');
  } finally {
    setApiDeviceButtonsBusy(false);
  }
};

let confirmTimeout: ReturnType<typeof setTimeout> | null = null;
let missingConfirmTimeout: ReturnType<typeof setTimeout> | null = null;
let confirmCleanupRegistered = false;

const resetClearConfirmation = () => {
  if (!advancedDeviceClearButton) return;
  advancedDeviceClearButton.classList.remove('confirming');
  advancedDeviceClearButton.textContent = 'Clear device data';
  if (confirmTimeout) {
    clearTimeout(confirmTimeout);
    confirmTimeout = null;
  }
};

const requestClearConfirmation = () => {
  if (!advancedDeviceClearButton) return;
  advancedDeviceClearButton.classList.add('confirming');
  advancedDeviceClearButton.textContent = 'Tap again to confirm';
  if (confirmTimeout) clearTimeout(confirmTimeout);
  confirmTimeout = setTimeout(() => {
    resetClearConfirmation();
  }, 5000);
};

const resetClearMissingConfirmation = () => {
  if (!advancedDeviceClearMissingButton) return;
  missingToClear = undefined;
  advancedDeviceClearMissingButton.classList.remove('confirming');
  advancedDeviceClearMissingButton.textContent = getMissingButtonLabel();
  if (missingConfirmTimeout) {
    clearTimeout(missingConfirmTimeout);
    missingConfirmTimeout = null;
  }
};

const requestClearMissingConfirmation = (deviceIds: string[]) => {
  if (!advancedDeviceClearMissingButton) return;
  missingToClear = deviceIds;
  advancedDeviceClearMissingButton.classList.add('confirming');
  const noun = deviceIds.length === 1 ? 'device' : 'devices';
  advancedDeviceClearMissingButton.textContent = `Tap again to clear ${deviceIds.length} ${noun}`;
  if (missingConfirmTimeout) clearTimeout(missingConfirmTimeout);
  missingConfirmTimeout = setTimeout(() => {
    resetClearMissingConfirmation();
  }, 5000);
};

const clearAllConfirmTimeouts = () => {
  if (confirmTimeout) {
    clearTimeout(confirmTimeout);
    confirmTimeout = null;
  }
  if (missingConfirmTimeout) {
    clearTimeout(missingConfirmTimeout);
    missingConfirmTimeout = null;
  }
};

const registerConfirmCleanup = () => {
  if (confirmCleanupRegistered) return;
  confirmCleanupRegistered = true;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', clearAllConfirmTimeouts);
  }
};

const logAndShowError = async (message: string, error: unknown) => {
  await logSettingsError(message, error, 'advancedDeviceCleanup');
  await showToastError(error, message);
};

/** Also after a failure: what could be cleared is gone. Nothing waits for it, so an unanswered read blocks nothing. */
const readAgainAfterClear = (read: () => Promise<void>) => {
  void read().catch((error: unknown) => (
    logSettingsError('Failed to read the settings again after clearing device data', error, 'advancedDeviceCleanup')
  ));
};

/** Rejects when not everything was cleared. The button is ready again once this settles. */
const runClear = async (
  button: typeof advancedDeviceClearButton, deviceIds: string[], reload: () => Promise<void>,
): Promise<void> => {
  setClearButtonBusy(button, true);
  button.replaceChildren('Clearing…');
  try {
    renderStoredDevices(await clearDeviceData(deviceIds));
  } catch (error) {
    readAgainAfterClear(refreshStoredDevices);
    throw error;
  } finally {
    setClearButtonBusy(button, false);
    resetClearConfirmation();
    resetClearMissingConfirmation();
    readAgainAfterClear(reload);
  }
};

const confirmClearMissing = async () => {
  resetClearConfirmation();
  setClearButtonBusy(advancedDeviceClearMissingButton, true);
  try {
    renderStoredDevices(await readStoredDevices());
  } catch (error) {
    setClearButtonBusy(advancedDeviceClearMissingButton, false);
    await logAndShowError('Could not check which devices are missing.', error);
    return;
  }
  setClearButtonBusy(advancedDeviceClearMissingButton, false);
  const deviceIds = missingDeviceIds(storedDevices ?? []);
  if (deviceIds.length === 0) {
    await showToast('No devices are missing from Homey any more.', 'ok');
    return;
  }
  requestClearMissingConfirmation(deviceIds);
};

/** `reload` reads the page's own copies of the settings again once a clear has changed them. */
export const initAdvancedDeviceCleanupHandlers = (reload: () => Promise<void>) => {
  if (!advancedDeviceClearButton || !advancedDeviceSelect || !advancedDeviceClearMissingButton) return;
  registerConfirmCleanup();

  advancedDeviceClearButton.addEventListener('click', async () => {
    const device = storedDevices?.find(({ deviceId }) => deviceId === advancedDeviceSelect.value);
    if (!device) {
      await showToast('Select a device first.', 'warn');
      return;
    }
    if (!advancedDeviceClearButton.classList.contains('confirming')) {
      resetClearMissingConfirmation();
      requestClearConfirmation();
      return;
    }
    resetClearConfirmation();
    try {
      await runClear(advancedDeviceClearButton, [device.deviceId], reload);
    } catch (error) {
      await logAndShowError('Failed to clear device data.', error);
      return;
    }
    await showToast(`Cleared PELS data for ${
      device.name === undefined ? `device ${device.deviceId}` : formatDisplayDeviceName(device.name)}.`, 'ok');
  });
  advancedDeviceSelect.addEventListener('change', resetClearConfirmation);

  advancedDeviceClearMissingButton.addEventListener('click', async () => {
    const deviceIds = missingToClear;
    if (!deviceIds) {
      await confirmClearMissing();
      return;
    }
    resetClearMissingConfirmation();
    try {
      await runClear(advancedDeviceClearMissingButton, deviceIds, reload);
    } catch (error) {
      await logAndShowError('Failed to clear devices not in Homey.', error);
      return;
    }
    await showToast(`Cleared ${deviceIds.length} device${deviceIds.length === 1 ? '' : 's'} not in Homey.`, 'ok');
  });
};

export const initAdvancedDeviceLoggerHandlers = () => {
  if (!advancedApiDeviceSelect || !advancedApiDeviceLogButton) return;

  registerConfirmCleanup();
  advancedApiDeviceRefreshButton?.addEventListener('click', async () => {
    await refreshApiDevices();
  });

  advancedApiDeviceLogButton.addEventListener('click', async () => {
    const deviceId = advancedApiDeviceSelect.value;
    if (!deviceId) {
      await showToast('Select a device first.', 'warn');
      return;
    }
    const device = apiDevicesCache.find((entry) => entry.id === deviceId);
    if (!device) {
      await showToast('Device not found. Refresh the list and try again.', 'warn');
      return;
    }
    const deviceName = formatDisplayDeviceName(device.name);

    try {
      setApiDeviceButtonsBusy(true);
      const result = await callApi<{ ok: boolean; error?: string } | null>(
        'POST',
        '/log_homey_device',
        { id: deviceId },
      );
      if (!result?.ok) {
        throw new Error(result?.error || 'UNABLE_TO_LOG_DEVICE');
      }
      await showToast(`Device payload written to logs for ${deviceName}.`, 'ok');
    } catch (error) {
      await logSettingsError('Failed to log Homey device', error, 'advancedDeviceLog');
      await showToastError(error, 'Failed to log Homey device.');
    } finally {
      setApiDeviceButtonsBusy(false);
    }
  });
};

export const refreshAdvancedDeviceLogger = async () => {
  if (!advancedApiDeviceSelect) return;
  if (apiDevicesCache.length > 0) {
    renderApiDeviceOptions(apiDevicesCache);
    return;
  }
  await refreshApiDevices(false);
};

/** The Advanced page opened: both of its device pickers load. */
export const refreshAdvancedDevices = async (): Promise<void> => {
  await Promise.all([refreshStoredDevices(), refreshAdvancedDeviceLogger()]);
};
