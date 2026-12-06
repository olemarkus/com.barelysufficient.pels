import { afterEach, expect, it, vi } from 'vitest';
import { installHomeyMock } from './helpers/homeyApiMock.ts';

vi.mock('../src/ui/logging.ts', () => ({
  logSettingsError: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.resetModules();
});

it('publishes an unavailable membership after the bounded initial roster read fails', async () => {
  document.body.innerHTML = '<div id="current-modes-root"></div><div id="main-operating-mode"></div>';
  const homey = installHomeyMock();
  homey.api.mockImplementation((_method, _path, callback) => {
    callback(new Error('roster unavailable'));
  });
  const { setHomeyClient } = await import('../src/ui/homey.ts');
  const {
    readHomeMembership,
    refreshHomeScope,
    subscribeToHomeScope,
  } = await import('../src/ui/homeScope.ts');
  const { initCurrentModes } = await import('../src/ui/currentModes.ts');
  setHomeyClient(homey as never);
  const states: string[] = [];
  subscribeToHomeScope(() => { states.push(readHomeMembership().state); });
  initCurrentModes();
  const { initOperatingModeSettings } = await import('../src/ui/operatingModeSettings.ts');
  initOperatingModeSettings();

  await refreshHomeScope();

  expect(homey.api.mock.calls.filter(([, path]) => path === '/ui_homes')).toHaveLength(2);
  const controls = document.querySelector('#main-operating-mode');
  expect(controls?.textContent).toContain('Home control settings could not be read.');
  expect(controls?.querySelector('md-text-button, md-outlined-button')).toBeNull();
  expect(readHomeMembership()).toEqual({ state: 'unavailable' });
  expect(states).toEqual(['unavailable']);
  expect(document.querySelector('#current-modes-root')?.textContent)
    .toContain('Modes couldn’t be loaded.');
  setHomeyClient(null);
  document.body.innerHTML = '';
});

it('retries the initial failed call once and keeps an accepted mode on a later transport failure', async () => {
  const homey = installHomeyMock();
  const { setHomeyClient } = await import('../src/ui/homey.ts');
  const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
  const { readMainOperatingMode } = await import('../src/ui/operatingMode.ts');
  setHomeyClient(homey);
  homey.api.mockImplementationOnce((_method, _path, callback) => callback(new Error('roster unavailable')));
  await refreshHomeScope();
  expect(homey.api).toHaveBeenCalledTimes(2);
  const metered = { mode: 'metered', generation: 0 };
  expect(readMainOperatingMode()).toEqual(metered);
  homey.api.mockImplementationOnce((_method, _path, callback) => callback(new Error('roster unavailable')));
  await refreshHomeScope();
  expect(homey.api).toHaveBeenCalledTimes(3);
  expect(readMainOperatingMode()).toEqual(metered);
});

it('drops the initial retry when a newer refresh admits the roster', async () => {
  const homey = installHomeyMock();
  const client = await import('../src/ui/homey.ts');
  const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
  const { readMainOperatingMode } = await import('../src/ui/operatingMode.ts');
  client.setHomeyClient(homey);
  let resumeRetry!: () => void;
  const pending = new Promise<void>((resolve) => { resumeRetry = resolve; });
  const sleep = vi.spyOn(client, 'sleep').mockImplementation(() => pending);
  homey.api.mockImplementationOnce((_method, _path, callback) => callback(new Error('roster unavailable')));
  const first = refreshHomeScope();
  await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
  await refreshHomeScope();
  resumeRetry();
  await first;
  expect(homey.api).toHaveBeenCalledTimes(2);
  expect(readMainOperatingMode()).toEqual({ mode: 'metered', generation: 0 });
});

it('reads the mode from a degraded first payload without assuming a device is in Main', async () => {
  document.body.innerHTML = '<div id="main-operating-mode"></div>';
  const controls = document.getElementById('main-operating-mode')!;
  const mode = { mode: 'price_only', generation: 1 };
  const homey = installHomeyMock({ uiState: { homes: { configDegraded: true, operatingMode: mode } } });
  const { setHomeyClient } = await import('../src/ui/homey.ts');
  const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
  const { isPriceOnlyDevice, readMainOperatingMode } = await import('../src/ui/operatingMode.ts');
  setHomeyClient(homey);
  const { initOperatingModeSettings } = await import('../src/ui/operatingModeSettings.ts');
  initOperatingModeSettings();
  await refreshHomeScope();
  expect(homey.api).toHaveBeenCalledTimes(1);
  expect(readMainOperatingMode()).toEqual(mode);
  expect(isPriceOnlyDevice('heater')).toBe(false);
  expect(controls.querySelector('.field__label')?.textContent).toBe('Home control');
  expect(controls.querySelector('md-outlined-button')).toHaveProperty('disabled', true);
  homey.__uiState.homes = {
    configDegraded: false, homes: [{ homeId: 'rental', name: 'Rental' }], membershipByDeviceId: {}, operatingMode: mode,
  };
  await refreshHomeScope();
  expect(isPriceOnlyDevice('heater')).toBe(true);
  expect(controls.querySelector('.field__label')?.textContent).toBe('Main home control');
  expect(controls.querySelector('md-outlined-button')).toHaveProperty('disabled', false);
});
