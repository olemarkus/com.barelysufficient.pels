import { createSelectOption } from './materialSelectOption.ts';
import {
  advancedDeviceClearButton,
  advancedDeviceClearMissingButton,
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

let storedDevices: StoredDevice[] = [];
let clearing = false;

const missingDevices = (): StoredDevice[] => storedDevices.filter(({ presence }) => presence.state === 'missing');

const renderStoredDevices = (devices: StoredDevice[]) => {
  storedDevices = devices;
  if (advancedDeviceSelect) {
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
  }
  renderClearControls();
};

/** Read from the runtime, which knows what it holds, each time the page opens and after a clear. */
const refreshStoredDevices = async (): Promise<void> => {
  if (!advancedDeviceSelect) return;
  try {
    renderStoredDevices(await readStoredDevices());
  } catch (error) {
    if (storedDevices.length === 0) {
      advancedDeviceSelect.replaceChildren(createSelectOption('', 'Could not load devices', true));
      renderClearControls();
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

const getMissingButtonLabel = (count: number) => (
  count > 0 ? `Clear devices not in Homey (${count})` : 'Clear devices not in Homey'
);

const renderClearControls = () => {
  if (advancedDeviceSelect) advancedDeviceSelect.disabled = clearing || storedDevices.length === 0;
  if (advancedDeviceClearButton) {
    advancedDeviceClearButton.disabled = clearing || storedDevices.length === 0;
  }
  const missing = missingDevices().length;
  if (advancedDeviceClearMissingButton) {
    advancedDeviceClearMissingButton.disabled = clearing || missing === 0;
    if (!clearing && !advancedDeviceClearMissingButton.classList.contains('confirming')) {
      advancedDeviceClearMissingButton.textContent = getMissingButtonLabel(missing);
    }
  }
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
  advancedDeviceClearMissingButton.classList.remove('confirming');
  advancedDeviceClearMissingButton.textContent = getMissingButtonLabel(missingDevices().length);
  if (missingConfirmTimeout) {
    clearTimeout(missingConfirmTimeout);
    missingConfirmTimeout = null;
  }
};

const requestClearMissingConfirmation = (count: number) => {
  if (!advancedDeviceClearMissingButton) return;
  advancedDeviceClearMissingButton.classList.add('confirming');
  advancedDeviceClearMissingButton.textContent = `Tap again to clear ${count}`;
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

type ClearRun = {
  button: typeof advancedDeviceClearButton;
  resetButton: () => void;
  deviceIds: string[];
  done: string;
  failed: string;
};

const runClear = async (run: ClearRun, reload: () => Promise<void>) => {
  const { button, resetButton, deviceIds, done, failed } = run;
  clearing = true;
  button.classList.add('is-busy');
  button.textContent = 'Clearing...';
  renderClearControls();
  try {
    let failure: unknown = null;
    await clearDeviceData(deviceIds).catch((error: unknown) => { failure = error; });
    // Read again after a failure too: what could be cleared is gone.
    await Promise.all([reload(), refreshStoredDevices()]).catch((error: unknown) => (
      logSettingsError('Failed to read the settings again after clearing device data', error, 'advancedDeviceCleanup')
    ));
    if (failure === null) {
      await showToast(done, 'ok');
      return;
    }
    await logSettingsError(failed, failure, 'advancedDeviceCleanup');
    await showToastError(failure, failed);
  } finally {
    clearing = false;
    button.classList.remove('is-busy');
    resetButton();
    renderClearControls();
  }
};

/** `reload` reads the page's own copies of the settings again once a clear has changed them. */
export const initAdvancedDeviceCleanupHandlers = (reload: () => Promise<void>) => {
  if (!advancedDeviceClearButton || !advancedDeviceSelect) return;
  registerConfirmCleanup();

  advancedDeviceClearButton.addEventListener('click', async () => {
    const device = storedDevices.find(({ deviceId }) => deviceId === advancedDeviceSelect.value);
    if (!device) {
      await showToast('Select a device first.', 'warn');
      return;
    }
    if (!advancedDeviceClearButton.classList.contains('confirming')) {
      requestClearConfirmation();
      return;
    }
    resetClearConfirmation();
    await runClear({
      button: advancedDeviceClearButton,
      resetButton: resetClearConfirmation,
      deviceIds: [device.deviceId],
      done: `Cleared PELS data for ${
        device.name === undefined ? `device ${device.deviceId}` : formatDisplayDeviceName(device.name)}.`,
      failed: 'Failed to clear device data.',
    }, reload);
  });
  advancedDeviceSelect.addEventListener('change', resetClearConfirmation);

  advancedDeviceClearMissingButton?.addEventListener('click', async () => {
    const deviceIds = missingDevices().map(({ deviceId }) => deviceId);
    if (deviceIds.length === 0) return;
    if (!advancedDeviceClearMissingButton.classList.contains('confirming')) {
      requestClearMissingConfirmation(deviceIds.length);
      return;
    }
    resetClearMissingConfirmation();
    await runClear({
      button: advancedDeviceClearMissingButton,
      resetButton: resetClearMissingConfirmation,
      deviceIds,
      done: `Cleared ${deviceIds.length} device${deviceIds.length === 1 ? '' : 's'} not in Homey.`,
      failed: 'Failed to clear devices not in Homey.',
    }, reload);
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
