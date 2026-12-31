import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceDataClearRead, StoredDevice } from '../../contracts/src/storedDeviceData.ts';
import { DEVICE_DATA_CLEAR_REQUEST } from '../../shared-domain/src/settings/deviceDataClear.ts';

const DEC_31 = Date.UTC(2026, 11, 31, 12);

const homey = vi.hoisted(() => ({
  callApi: vi.fn(),
  setSetting: vi.fn(),
  getHomeyTimezone: () => 'Europe/Oslo',
  sleep: () => Promise.resolve(),
}));
const toast = vi.hoisted(() => ({ showToast: vi.fn(async () => {}), showToastError: vi.fn(async () => {}) }));
vi.mock('../src/ui/homey.ts', () => homey);
vi.mock('../src/ui/toast.ts', () => toast);
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn(async () => {}) }));

type Button = HTMLElement & { disabled: boolean };
const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const select = () => element<HTMLSelectElement>('advanced-device-select');
const clearOne = () => element<Button>('advanced-device-clear');
const clearMissing = () => element<Button>('advanced-device-clear-missing');
const labels = () => Array.from(select().querySelectorAll('md-select-option')).map((option) => option.textContent);

const LISTED: StoredDevice = { deviceId: 'heater', name: 'Heater', presence: { state: 'listed' } };
const TANK: StoredDevice = { deviceId: 'tank', name: 'Tank', presence: { state: 'missing', sinceMs: DEC_31 } };
const NAMELESS: StoredDevice = { deviceId: 'old-1', presence: { state: 'missing' } };

/** The runtime: what it holds, and the outcome it gives a request after one poll still running. */
const runtime = (devices: StoredDevice[], outcome: 'done' | 'failed' = 'done') => {
  let clear: DeviceDataClearRead = { state: 'idle' };
  let polls = 0;
  let stored = devices;
  homey.callApi.mockImplementation(async () => {
    if (clear.state === 'running' && (polls += 1) > 1) {
      clear = { state: outcome, requestId: clear.requestId };
    }
    return { storedDeviceData: { devices: stored, clear } };
  });
  homey.setSetting.mockImplementation(async (_key: string, request: { id: string; deviceIds: string[] }) => {
    clear = { state: 'running', requestId: request.id };
    if (outcome === 'done') stored = stored.filter(({ deviceId }) => !request.deviceIds.includes(deviceId));
  });
};

const openAdvanced = async () => {
  const reload = vi.fn(async () => {});
  const advanced = await import('../src/ui/advanced.ts');
  advanced.initAdvancedDeviceCleanupHandlers(reload);
  await advanced.refreshAdvancedDevices();
  return reload;
};

describe('Clear device data', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    document.body.innerHTML = `
      <md-filled-select id="advanced-device-select"></md-filled-select>
      <small id="advanced-device-load-error" hidden></small>
      <md-outlined-button id="advanced-device-clear"></md-outlined-button>
      <md-outlined-button id="advanced-device-clear-missing"></md-outlined-button>`;
  });

  it('lists what the runtime holds, with the day a device left Homey', async () => {
    runtime([TANK, LISTED, NAMELESS, { deviceId: 'new-1', presence: { state: 'listed' } }]);
    await openAdvanced();
    expect(homey.callApi).toHaveBeenCalledWith('GET', '/ui_devices?deviceData=stored');
    expect(labels()).toEqual([
      'Select a device', 'Heater', 'Tank, not in Homey since 31 December',
      'Unknown device (new-1)', 'Unknown device (old-1), not in Homey',
    ]);
    expect(clearMissing().textContent).toBe('Clear devices not in Homey (2)');
  });

  it('asks the runtime to clear one device after a second tap, then reads the page\'s copies again', async () => {
    runtime([LISTED, TANK]);
    const reload = await openAdvanced();
    select().value = 'heater';

    clearOne().click();
    expect(clearOne().textContent).toBe('Tap again to confirm');
    expect(homey.setSetting).not.toHaveBeenCalled();

    clearOne().click();
    await vi.waitFor(() => expect(toast.showToast).toHaveBeenCalledWith('Cleared PELS data for Heater.', 'ok'));
    // The request is the page's only write.
    expect(homey.setSetting.mock.calls).toEqual([
      [DEVICE_DATA_CLEAR_REQUEST, { id: expect.any(String), deviceIds: ['heater'] }],
    ]);
    expect(reload).toHaveBeenCalledOnce();
    expect(labels()).toEqual(['Select a device', 'Tank, not in Homey since 31 December']);
    await vi.waitFor(() => expect(clearOne().textContent).toBe('Clear device data'));
  });

  it('clears every device not in Homey, and only those', async () => {
    runtime([LISTED, TANK, NAMELESS]);
    await openAdvanced();
    clearMissing().click();
    await vi.waitFor(() => expect(clearMissing().textContent).toBe('Tap again to clear 2 devices'));
    clearMissing().click();
    await vi.waitFor(() => expect(toast.showToast).toHaveBeenCalledWith('Cleared 2 devices not in Homey.', 'ok'));
    expect(homey.setSetting.mock.calls[0]?.[1]).toMatchObject({ deviceIds: ['tank', 'old-1'] });
    await vi.waitFor(() => expect(clearMissing().textContent).toBe('Clear devices not in Homey (0)'));
    expect(clearMissing().disabled).toBe(true);
  });

  it('says so when something could not be cleared, and still reads the copies of what was', async () => {
    runtime([TANK], 'failed');
    const reload = await openAdvanced();
    select().value = 'tank';
    clearOne().click();
    clearOne().click();
    await vi.waitFor(() => expect(toast.showToastError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'PELS could not clear everything. Try again.' }), 'Failed to clear device data.',
    ));
    expect(reload).toHaveBeenCalledOnce();
    expect(labels()).toContain('Tank, not in Homey since 31 December');
    await vi.waitFor(() => expect(clearOne().disabled).toBe(false));
  });

  it('counts the missing devices again before it asks, and clears those it counted', async () => {
    runtime([LISTED, TANK, NAMELESS]);
    await openAdvanced();
    runtime([LISTED, TANK]);
    clearMissing().click();
    await vi.waitFor(() => expect(clearMissing().textContent).toBe('Tap again to clear 1 device'));
    clearMissing().click();
    await vi.waitFor(() => expect(toast.showToast).toHaveBeenCalledWith('Cleared 1 device not in Homey.', 'ok'));
    expect(homey.setSetting.mock.calls[0]?.[1]).toMatchObject({ deviceIds: ['tank'] });
  });

  it('asks nothing when the missing devices are back', async () => {
    runtime([TANK]);
    await openAdvanced();
    runtime([{ ...TANK, presence: { state: 'listed' } }]);
    clearMissing().click();
    await vi.waitFor(() => expect(toast.showToast).toHaveBeenCalledWith('No devices are missing from Homey any more.', 'ok'));
    expect(clearMissing().textContent).toBe('Clear devices not in Homey (0)');
    expect(clearMissing().disabled).toBe(true);
    expect(clearOne().disabled).toBe(false);
  });

  it('is off while the devices load, and says how to try again when they do not', async () => {
    let fail: (error: Error) => void = () => {};
    homey.callApi.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    const opened = openAdvanced();
    await vi.waitFor(() => expect(labels()).toEqual(['Loading devices…']));
    expect([select(), clearOne(), clearMissing()].map(({ disabled }) => disabled)).toEqual([true, true, true]);
    fail(new Error('Homey unavailable'));
    await expect(opened).rejects.toThrow('Homey unavailable');
    expect(labels()).toEqual(['Could not load devices']);
    expect(element('advanced-device-load-error').hidden).toBe(false);
    expect([select(), clearOne(), clearMissing()].map(({ disabled }) => disabled)).toEqual([true, true, true]);
    expect(clearMissing().textContent).toBe('Clear devices not in Homey');

    runtime([LISTED]);
    const { refreshAdvancedDevices } = await import('../src/ui/advanced.ts');
    await refreshAdvancedDevices();
    expect(labels()).toEqual(['Select a device', 'Heater']);
    expect(element('advanced-device-load-error').hidden).toBe(true);
  });

  it('waits for a second tap on one button at a time', async () => {
    runtime([LISTED, TANK]);
    await openAdvanced();
    select().value = 'heater';
    clearOne().click();
    clearMissing().click();
    await vi.waitFor(() => expect(clearMissing().textContent).toBe('Tap again to clear 1 device'));
    expect(clearOne().textContent).toBe('Clear device data');
    clearOne().click();
    expect(clearOne().textContent).toBe('Tap again to confirm');
    expect(clearMissing().textContent).toBe('Clear devices not in Homey (1)');
    expect(homey.setSetting).not.toHaveBeenCalled();
  });

  it('is ready again when Homey never says which devices are missing', async () => {
    runtime([TANK]);
    await openAdvanced();
    vi.useFakeTimers();
    try {
      homey.callApi.mockImplementation(() => new Promise(() => {}));
      clearMissing().click();
      expect(clearMissing().disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(toast.showToastError).toHaveBeenCalledWith(expect.objectContaining({
        message: 'Homey did not answer. Try again in a moment.',
      }), 'Could not check which devices are missing.');
      expect(clearMissing().disabled).toBe(false);
      expect(clearMissing().textContent).toBe('Clear devices not in Homey (1)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps asking after a read that failed', async () => {
    runtime([TANK]);
    await openAdvanced();
    homey.callApi.mockRejectedValueOnce(new Error('Homey unavailable'));
    select().value = 'tank';
    clearOne().click();
    clearOne().click();
    await vi.waitFor(() => expect(toast.showToast).toHaveBeenCalledWith('Cleared PELS data for Tank.', 'ok'));
    expect(toast.showToastError).not.toHaveBeenCalled();
  });

  it('stops waiting after a minute for a call Homey never answers', async () => {
    runtime([TANK]);
    await openAdvanced();
    vi.useFakeTimers();
    try {
      homey.callApi.mockImplementation(() => new Promise(() => {}));
      select().value = 'tank';
      clearOne().click();
      clearOne().click();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(clearOne().textContent).toBe('Clearing…');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(toast.showToastError).toHaveBeenCalledWith(expect.objectContaining({
        message: 'PELS has not confirmed the clearing yet. Reopen this page to check the device list.',
      }), 'Failed to clear device data.');
      expect(clearOne().textContent).toBe('Clear device data');
      expect(clearOne().disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is ready again while its message still shows', async () => {
    runtime([LISTED, TANK]);
    await openAdvanced();
    toast.showToast.mockImplementationOnce(() => new Promise(() => {}));
    select().value = 'tank';
    clearOne().click();
    clearOne().click();
    await vi.waitFor(() => expect(toast.showToast).toHaveBeenCalled());
    expect(clearOne().disabled).toBe(false);
    expect(clearOne().textContent).toBe('Clear device data');
    expect(select().disabled).toBe(false);
  });
});
