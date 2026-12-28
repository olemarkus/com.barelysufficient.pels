import type { MdDialog } from '@material/web/dialog/dialog.js';
import type { MdFilledSelect } from '@material/web/select/filled-select.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevicePowerSetupEntry, DevicePowerSetupSocket } from '../../contracts/src/settingsUi/devices.ts';
import {
  DEVICE_POWER_HISTORY_IMPORT, readDevicePowerHistoryImport,
} from '../../shared-domain/src/settings/devicePowerHistoryImport.ts';
import { setHomeyClient } from '../src/ui/homey.ts';
import { createHomeyMock } from './helpers/homeyApiMock.ts';
import { HOMEY_ENERGY_SETUP_DOCS_URL } from '../../shared-domain/src/homeyEnergySetup.ts';
import {
  CONTROLLABLE_DEVICES, DEVICE_BINARY_SWITCHES, DEVICE_POWER_SOURCES, LAST_RESORT_DEVICES,
} from '../../shared-domain/src/settings/settingsKeys.ts';
import { state } from '../src/ui/state.ts';
import type { SettingsUiDeviceView } from '../src/ui/state.ts';
import {
  acceptDevicePowerSetup, openGuidedDeviceSetup, readDeviceSetupEntries, readLastResortSetup,
  renderDeviceDetailPowerSetup, renderDevicePowerSetup,
} from '../src/ui/devicePowerSetup.ts';
import { withMeteringSocketChoices } from '../src/ui/devicePowerSetupSockets.ts';

const write = vi.hoisted(() => vi.fn());
vi.mock('../src/ui/deviceDetail/settingsWrite.ts', () => ({
  createSerializedAsyncRunner: () => ((operation: () => Promise<unknown>) => operation()),
  writeFreshSetting: write,
  readRecordSettingStrict: (value: unknown) => value,
}));

const device = (overrides: Partial<DevicePowerSetupEntry> = {}): DevicePowerSetupEntry => ({
  id: 'spa',
  name: 'Tuins Spa',
  homeId: 'main',
  configured: false,
  sourceId: null,
  sourceReady: false,
  defaultBinarySwitchAvailable: true,
  binarySwitches: [{ id: 'onoff.heater', name: 'Heater' }],
  lastResortAvailable: true,
  acceptsMeteringSocket: true,
  usedBy: null,
  ...overrides,
});

const socket = (overrides: Partial<DevicePowerSetupSocket> = {}): DevicePowerSetupSocket => ({
  id: 'socket', name: 'Spa-stroommeter', state: 'selectable', homeId: 'main', usedBy: null, measuredPowerW: 1700,
  ...overrides,
});

const accept = (overrides?: Partial<DevicePowerSetupEntry>, meteringSockets = [socket()]) => {
  acceptDevicePowerSetup({ temperatureSensorsByHome: {}, devices: [device(overrides)], waitingForValue: [], meteringSockets });
};

const prefix = 'device-power-setup';

const query = <T extends HTMLElement>(suffix: string, id = prefix): T => {
  const element = document.querySelector<T>(`#${id}-${suffix}`);
  if (!element) throw new Error(`Missing device setup control ${id}-${suffix}`);
  return element;
};

const select = (suffix: string, value: string, id = prefix) => {
  const control = query<MdFilledSelect>(suffix, id);
  control.value = value;
  control.dispatchEvent(new Event('change'));
  return control;
};

const setup = () => {
  document.body.innerHTML = `
    <md-dialog id="device-power-setup">
      <h3 slot="headline"></h3>
      <div data-setup-host></div><p data-setup-review></p><p data-setup-simulation></p><p data-setup-status></p>
      <button data-setup-dismiss></button><button data-setup="save"></button>
    </md-dialog>
    <div id="device-detail-power-meter" hidden></div>
    <div id="device-detail-binary-switch" hidden></div>
    <div id="device-detail-last-resort" hidden></div>`;
  const dialog = document.getElementById(prefix) as MdDialog;
  vi.spyOn(dialog, 'show').mockImplementation(async () => { dialog.open = true; });
  vi.spyOn(dialog, 'close').mockImplementation(async () => { dialog.open = false; });
  const refresh = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const manage = vi.fn<(id: string, enabled: boolean) => Promise<boolean>>().mockResolvedValue(true);
  const managedDisabledReason = vi.fn<() => string | null>().mockReturnValue(null);
  const offersHomeyEnergy = vi.fn().mockReturnValue(false);
  const powerGuidance = () => 'No power reading. Ways to limit it.';
  const actions = { refresh, manage, managedDisabledReason, offersHomeyEnergy, powerGuidance, simulation: () => true };
  renderDevicePowerSetup(actions);
  openGuidedDeviceSetup('spa');
  const save = query<HTMLButtonElement>('save');
  return { dialog, refresh, manage, actions, save };
};

const configured = { configured: true, binarySwitchId: 'onoff.heater', sourceId: 'socket' } as const;
const review = (save: HTMLButtonElement) => {
  select('source', 'socket');
  select('binary', 'onoff.heater');
  expect(save.disabled).toBe(false);
  save.click();
};

describe('Guided device setup', () => {
  it('resolves choices per device without exposing another home’s readings', () => {
    const catalog = [
      socket({ usedBy: 'spa', measuredPowerW: 0 }),
      socket({ id: 'managed', state: 'managed', measuredPowerW: undefined }),
      socket({ id: 'disabled', state: 'unavailable', measuredPowerW: undefined }),
      socket({ id: 'garage', homeId: 'garage' }),
      socket({ id: 'assigned-garage', homeId: 'garage', usedBy: 'other' }),
      socket({ id: 'spa' }),
    ];
    const choicesFor = (entry: DevicePowerSetupEntry) => withMeteringSocketChoices(entry, catalog).sources
      .map(({ id, state, measuredPowerW }) => ({ id, state, ...(measuredPowerW === undefined ? {} : { measuredPowerW }) }));

    expect(choicesFor(device({ sourceId: 'socket' }))).toEqual([
      { id: 'socket', state: 'selectable', measuredPowerW: 0 },
      { id: 'managed', state: 'managed' },
      { id: 'disabled', state: 'unavailable' },
      { id: 'garage', state: 'unavailable' },
      { id: 'assigned-garage', state: 'assigned' },
    ]);
    expect(choicesFor(device({ id: 'other', sourceId: 'socket', acceptsMeteringSocket: false }))).toEqual([
      { id: 'socket', state: 'assigned' },
      { id: 'managed', state: 'unavailable' },
      { id: 'disabled', state: 'unavailable' },
      { id: 'garage', state: 'unavailable' },
      { id: 'assigned-garage', state: 'unavailable' },
      { id: 'spa', state: 'unavailable' },
    ]);
  });

  it('retains the accepted setup when the sensor catalog is malformed', () => {
    const devices = [device()];
    const sensor = { id: 'room', name: 'Room', available: true, temperatureC: 20, temperatureChangedAtMs: 100 };
    acceptDevicePowerSetup({ devices, waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: { main: [sensor] } });
    expect(readDeviceSetupEntries()).toBe(devices);
    const badSensor = { ...sensor, temperatureC: NaN };
    for (const main of [{}, [badSensor]]) {
      acceptDevicePowerSetup({ devices: [], waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: { main } });
      expect(readDeviceSetupEntries()).toBe(devices);
    }
  });

  beforeEach(() => {
    write.mockReset().mockResolvedValue({});
    accept();
  });

  it('requires an explicit switch choice and activates only after reading back the wiring', async () => {
    const { dialog, refresh, manage, save } = setup();
    expect(dialog.querySelector('[slot="headline"]')?.textContent).toBe('Set up Tuins Spa');
    expect(save.disabled).toBe(true);
    select('source', 'socket');
    expect(query('help').textContent).toContain(`${(1700).toLocaleString()} W`);
    expect(save.disabled).toBe(true);
    select('binary', 'onoff.heater');
    expect(write).not.toHaveBeenCalled();
    save.click();
    expect(dialog.querySelector('[data-setup-review]')?.textContent).toContain('PELS can turn off Heater.');
    expect(dialog.querySelector('[data-setup-review]')?.textContent)
      .toContain(`Latest reading: ${(1700).toLocaleString()} W.`);
    expect(save.textContent).toBe('Add to PELS');
    refresh.mockImplementation(async () => {
      expect(manage).not.toHaveBeenCalled();
      accept({ ...configured, sourceReady: true });
      return true;
    });
    save.click();
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(manage).toHaveBeenCalledExactlyOnceWith('spa', true);
    expect(write.mock.calls.map(([request]) => request.key)).toEqual([DEVICE_BINARY_SWITCHES, DEVICE_POWER_SOURCES]);
  });

  it('keeps wiring and retries without activating while a meter has no reading', async () => {
    const { actions, dialog, refresh, manage, save } = setup();
    review(save);
    refresh.mockImplementation(async () => {
      accept(configured);
      return true;
    });
    save.click();
    await vi.waitFor(() => expect(dialog.textContent).toContain('Wait for its first power reading'));
    expect(manage).not.toHaveBeenCalled();
    expect(save.textContent).toBe('Check meter');
    accept(configured, []);
    renderDevicePowerSetup(actions);
    expect(save.disabled).toBe(false);
    refresh.mockImplementation(async () => {
      accept({ ...configured, sourceReady: true });
      return true;
    });
    save.click();
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('shows why management was refused and retries without rewriting confirmed wiring', async () => {
    const { actions, dialog, refresh, manage, save } = setup();
    review(save);
    refresh.mockImplementation(async () => {
      accept({ ...configured, sourceReady: true });
      return true;
    });
    manage.mockResolvedValueOnce(false);
    actions.managedDisabledReason.mockReturnValue('PELS could not find this device in the refreshed device list.');
    save.click();
    await vi.waitFor(() => expect(dialog.querySelector('[data-setup-status]')?.textContent)
      .toBe('PELS could not find this device in the refreshed device list.'));
    expect(save.textContent).toBe('Add to PELS');
    expect(write).toHaveBeenCalledTimes(2);
    save.click();
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(manage).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('checks the reviewed meter after an outside change and keeps the original choice for a deliberate retry', async () => {
    const { actions, dialog, refresh, manage, save } = setup();
    review(save);
    refresh.mockImplementation(async () => {
      accept(configured);
      return true;
    });
    save.click();
    await vi.waitFor(() => expect(save.textContent).toBe('Check meter'));
    accept({ ...configured, sourceId: null });
    renderDevicePowerSetup(actions);
    refresh.mockImplementation(async () => {
      accept({ ...configured, sourceId: null });
      return true;
    });
    save.click();
    await vi.waitFor(() => expect(dialog.textContent).toContain('Could not confirm the power source.'));
    expect(query<MdFilledSelect>('source').value).toBe('socket');
    expect(manage).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('warns in guided review when replacing a saved source', () => {
    const sources = [
      socket(), socket({ id: 'replacement', name: 'New socket', measuredPowerW: undefined }),
    ];
    accept(configured, sources);
    const { dialog, save } = setup();
    expect(query('source-change').hidden).toBe(true);

    select('source', 'replacement');
    expect(query('source-change').textContent).toContain('starts learning running power again');
    expect(query('source-change').hidden).toBe(false);

    save.click();
    expect(dialog.querySelector('[data-setup-review]')?.textContent).toContain('starts learning running power again');
    expect(write).not.toHaveBeenCalled();
  });

  it('saves a newly released socket after going back from a confirmed meter', async () => {
    const other = socket({ id: 'second', name: 'Other meter', state: 'managed', measuredPowerW: undefined });
    const sources = [socket(), other];
    accept(undefined, sources);
    const { dialog, refresh, manage, save } = setup();
    review(save);
    refresh.mockImplementation(async () => {
      accept(configured, sources);
      return true;
    });
    save.click();
    await vi.waitFor(() => expect(save.textContent).toBe('Check meter'));
    dialog.querySelector<HTMLButtonElement>('[data-setup-dismiss]')?.click();
    const releasedSources = [socket(), socket({ ...other, state: 'selectable' })];
    refresh.mockImplementationOnce(async () => {
      accept(configured, releasedSources);
      return true;
    });
    query('managed-sockets').querySelector<HTMLElement>('md-text-button')?.click();
    await vi.waitFor(() => expect(query<MdFilledSelect>('source').value).toBe('second'));
    save.click();
    refresh.mockImplementation(async () => {
      accept({ ...configured, sourceId: 'second', sourceReady: true }, releasedSources);
      return true;
    });
    save.click();
    await vi.waitFor(() => expect(dialog.open).toBe(false));
    expect(write.mock.calls.map(([request]) => request.key)).toEqual([
      DEVICE_BINARY_SWITCHES, DEVICE_POWER_SOURCES, DEVICE_POWER_SOURCES,
    ]);
    expect(manage.mock.calls).toEqual([['second', false], ['spa', true]]);
  });

  it('shows both unmetered paths until the user picks a meter or last resort', () => {
    const { actions, save } = setup();
    const homeyEnergy = query('homey-energy');
    const lastResort = query('last-resort');
    const toggle = query<HTMLElement & { selected: boolean }>('last-resort-toggle');
    expect(homeyEnergy.hidden).toBe(true);

    actions.offersHomeyEnergy.mockReturnValue(true);
    renderDevicePowerSetup(actions);
    expect(query('help').textContent).toContain('Choose a metering socket');
    expect(homeyEnergy.hidden).toBe(false);
    expect(homeyEnergy.textContent).toContain("Only if the draw stays steady");
    expect(homeyEnergy.querySelector('a')?.href).toBe(HOMEY_ENERGY_SETUP_DOCS_URL);
    expect(lastResort.hidden).toBe(false);
    expect(toggle.selected).toBe(false);

    select('binary', 'onoff.heater');
    toggle.selected = true;
    toggle.dispatchEvent(new Event('change'));
    expect(homeyEnergy.hidden).toBe(true);
    expect(query('maximum').closest('.md-field-row')).toHaveProperty('hidden', false);
    expect(query('last-resort-help').textContent).toBe('Enter Maximum power so PELS can limit it as a last resort.');
    expect(save.disabled).toBe(true);
    expect(write).not.toHaveBeenCalled();

    toggle.selected = false;
    toggle.dispatchEvent(new Event('change'));
    expect(homeyEnergy.hidden).toBe(false);
    select('source', 'socket');
    expect(homeyEnergy.hidden).toBe(true);
    expect(lastResort.hidden).toBe(true);
  });

  it('names only the ways that remain when there is no metering socket', () => {
    acceptDevicePowerSetup({
      temperatureSensorsByHome: {}, waitingForValue: [], meteringSockets: [],
      devices: [device({ binarySwitches: [], defaultBinarySwitchAvailable: true, lastResortAvailable: true })],
    });
    setup();
    expect(query('source-field').hidden).toBe(true);
    expect(query('power-choices').textContent).toBe('No power reading. Ways to limit it.');
    expect(query('power-choices').hidden).toBe(false);
  });

  it('adds a device whose draw is set in Homey Energy', () => {
    acceptDevicePowerSetup({
      temperatureSensorsByHome: {}, waitingForValue: [], meteringSockets: [],
      devices: [device({
        binarySwitches: [], defaultBinarySwitchAvailable: true, lastResortAvailable: false, homeyEnergyW: 2000,
      })],
    });
    const { dialog, save } = setup();
    expect(query('help').textContent).toBe('From Homey Energy: 2,000 W when on.');
    expect(save.disabled).toBe(false);
    save.click();
    expect(dialog.querySelector('[data-setup-review]')?.textContent)
      .toBe('From Homey Energy: 2,000 W when on. PELS can turn off the default on/off switch.');
  });

  it('shows zero watts from a device with its own meter when reviewing setup', () => {
    accept({ ownPowerW: 0, binarySwitches: [] });
    const { dialog, save } = setup();
    save.click();
    expect(dialog.querySelector('[data-setup-review]')?.textContent).toContain('Latest reading: 0 W.');
  });

  it('retains the draft for retry after a partial save or skipped refresh', async () => {
    const { actions, dialog, refresh, manage, save } = setup();
    review(save);
    const control = query<MdFilledSelect>('binary');
    write.mockResolvedValueOnce({}).mockResolvedValueOnce(null);
    refresh.mockImplementationOnce(async () => {
      accept({ binarySwitchId: 'onoff.heater' });
      renderDevicePowerSetup(actions);
      return true;
    }).mockResolvedValueOnce(false);
    save.click();
    await vi.waitFor(() => expect(dialog.textContent).toContain('Try again'));
    expect(save.disabled).toBe(false);
    expect(control.value).toBe('onoff.heater');
    expect(query<MdFilledSelect>('source').value).toBe('socket');
    save.click();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(manage).not.toHaveBeenCalled();
  });

  it('offers a managed socket as a meter only after the user releases it and the app confirms', async () => {
    accept(undefined, [socket({ state: 'managed', measuredPowerW: undefined })]);
    const { refresh, manage } = setup();
    const picker = query<MdFilledSelect>('source');
    expect(picker.querySelector('[value="socket"]')).toHaveProperty('disabled', true);
    refresh.mockImplementation(async () => { accept(); return true; });
    query('managed-sockets').querySelector<HTMLElement>('md-text-button')?.click();
    await vi.waitFor(() => expect(picker.value).toBe('socket'));
    expect(manage).toHaveBeenCalledExactlyOnceWith('socket', false);
    expect(write).not.toHaveBeenCalled();
  });

  it('offers a maximum for last-resort control only if a usable switch is chosen', () => {
    accept({ defaultBinarySwitchAvailable: false });
    const { save } = setup();
    const toggle = query<HTMLElement & { selected: boolean; disabled: boolean }>('last-resort-toggle');
    expect(toggle.disabled).toBe(true);
    select('binary', 'onoff.heater');
    expect(toggle.disabled).toBe(false);
    toggle.selected = true;
    toggle.dispatchEvent(new Event('change'));
    expect(save.disabled).toBe(true);
    const maximum = query<HTMLInputElement>('maximum');
    maximum.value = '6000';
    maximum.dispatchEvent(new Event('input'));
    expect(save.disabled).toBe(false);
  });
});

describe('Device detail setup', () => {
  beforeEach(() => accept());

  it('shows each part in its own section and hides parts for a reserved socket', () => {
    setup();
    const parts = ['device-detail-power-meter', 'device-detail-binary-switch', 'device-detail-last-resort'];
    renderDeviceDetailPowerSetup('spa');
    expect(parts.map((id) => document.getElementById(id)?.hidden)).toEqual([false, false, false]);
    accept({ ...configured, sourceReady: true, binarySwitchId: null, binarySwitches: [] });
    renderDeviceDetailPowerSetup('spa');
    expect(parts.map((id) => document.getElementById(id)?.hidden)).toEqual([false, true, true]);
    accept({ usedBy: 'heater' });
    renderDeviceDetailPowerSetup('spa');
    expect(parts.map((id) => document.getElementById(id)?.hidden)).toEqual([true, true, true]);
  });

  type WriteRequest = { key: string; mutate: (current: Record<string, unknown>) => Record<string, unknown> };
  const writes = (): WriteRequest[] => write.mock.calls.map(([request]) => request as WriteRequest);
  const relay: Partial<DevicePowerSetupEntry> = { configured: true, binarySwitchId: 'onoff.heater' };
  const lastResort = <T extends HTMLElement>(suffix: string) => query<T>(suffix, 'device-detail-last-resort');

  it('saves Power-limit control as it changes, offering a typed figure as the maximum', async () => {
    write.mockReset().mockResolvedValue({});
    accept(relay, []);
    state.deviceExpectedPowerOverrides = { spa: { kw: 2.5, ts: 1, origin: 'settings' } };
    setup();
    renderDeviceDetailPowerSetup('spa');
    expect(document.querySelector('#device-detail-last-resort .md-switch-row__label')?.textContent)
      .toBe('Power-limit control');
    expect(lastResort('save').hidden).toBe(true);

    const toggle = lastResort<HTMLElement & { selected: boolean }>('last-resort-toggle');
    toggle.selected = true;
    toggle.dispatchEvent(new Event('change'));

    expect(lastResort<HTMLInputElement>('maximum').value).toBe('2500');
    await vi.waitFor(() => expect(writes().map(({ key }) => key)).toEqual([CONTROLLABLE_DEVICES, LAST_RESORT_DEVICES]));
    expect(writes()[0]?.mutate({})).toEqual({ spa: true });
    expect(writes()[1]?.mutate({ other: 900 })).toEqual({ other: 900, spa: 2500 });
    state.deviceExpectedPowerOverrides = {};
    state.controllableMap = {};
  });

  it('keeps Power-limit control on when it is turned on before a maximum is entered', async () => {
    write.mockReset().mockResolvedValue({});
    accept(relay, []);
    state.controllableMap = {};
    const { refresh } = setup();
    renderDeviceDetailPowerSetup('spa');
    const toggle = lastResort<HTMLElement & { selected: boolean }>('last-resort-toggle');
    toggle.selected = true;
    toggle.dispatchEvent(new Event('change'));

    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(writes().map(({ key }) => key)).toEqual([CONTROLLABLE_DEVICES]);
    expect(writes()[0]?.mutate({ other: false })).toEqual({ other: false, spa: true });
    state.controllableMap = {};
  });

  it('locks the Power-limit switch while turning it on is saving, so a quick off is not lost', async () => {
    let finish: (value: unknown) => void = () => {};
    write.mockReset().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue({});
    accept(relay, []);
    state.controllableMap = {};
    setup();
    renderDeviceDetailPowerSetup('spa');
    const toggle = lastResort<HTMLElement & { selected: boolean; disabled: boolean }>('last-resort-toggle');
    toggle.selected = true;
    toggle.dispatchEvent(new Event('change'));

    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(toggle.disabled).toBe(true);
    finish({});
    await vi.waitFor(() => expect(toggle.disabled).toBe(false));
    state.controllableMap = {};
  });

  it('changes the switch of a relay awaiting its maximum without touching Power-limit control or last resort', async () => {
    write.mockReset().mockResolvedValue({});
    accept({ ...relay, binarySwitches: [{ id: 'onoff.heater', name: 'Heater' }, { id: 'onoff.pump', name: 'Pump' }] });
    state.controllableMap = { spa: true };
    setup();
    renderDeviceDetailPowerSetup('spa');

    select('binary', 'onoff.pump', 'device-detail-binary-switch');
    query<HTMLButtonElement>('save', 'device-detail-binary-switch').click();

    await vi.waitFor(() => expect(writes().length).toBeGreaterThan(0));
    expect(writes().map(({ key }) => key)).toEqual([DEVICE_BINARY_SWITCHES]);
    state.controllableMap = {};
  });

  it('shows Power-limit control On while it awaits a maximum, and turns the setting off with the switch', async () => {
    write.mockReset().mockResolvedValue({});
    accept(relay, []);
    state.controllableMap = { spa: true };
    setup();
    renderDeviceDetailPowerSetup('spa');
    const toggle = lastResort<HTMLElement & { selected: boolean }>('last-resort-toggle');
    expect(toggle.selected).toBe(true);
    expect(lastResort<HTMLInputElement>('maximum').value).toBe('');
    expect(lastResort('last-resort-help').textContent).toBe('Enter Maximum power so PELS can limit it as a last resort.');

    toggle.selected = false;
    toggle.dispatchEvent(new Event('change'));

    await vi.waitFor(() => expect(writes().map(({ key }) => key)).toEqual([CONTROLLABLE_DEVICES]));
    expect(writes()[0]?.mutate({ spa: true, other: true })).toEqual({ spa: false, other: true });
    state.controllableMap = {};
  });

  it('hands a last-resort relay that is now measured to Power-limit control', async () => {
    write.mockReset().mockResolvedValue({});
    accept({ ...relay, lastResortMaximumW: 3000, lastResortAvailable: false, ownPowerW: 1200 });
    state.latestDevices = [{ id: 'spa', name: 'Tuins Spa', powerCapable: true } as SettingsUiDeviceView];
    state.controllableMap = {};
    const { refresh } = setup();
    renderDeviceDetailPowerSetup('spa');
    expect(lastResort('now-measured').hidden).toBe(false);

    lastResort('now-measured-action').click();

    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(writes().map(({ key }) => key)).toEqual([LAST_RESORT_DEVICES, CONTROLLABLE_DEVICES]);
    expect(writes()[0]?.mutate({ spa: 3000, other: 900 })).toEqual({ other: 900 });
    expect(writes()[1]?.mutate({})).toEqual({ spa: true });
    state.latestDevices = [];
  });

  it('keeps the external meter ahead of a stale last-resort maximum', () => {
    accept({ ...configured, lastResortMaximumW: 4500 });
    expect(readLastResortSetup('spa')).toBeUndefined();
  });
});

describe('Metering socket meter history', () => {
  const detailId = 'device-detail-power-meter';
  const control = <T extends HTMLElement>(suffix: string): T => query<T>(suffix, detailId);
  const openImport = () => control('history-import').click();
  const confirm = () => control('history-confirm').click();

  const openExternalSensors = () => {
    const { refresh, dialog: guidedDialog } = setup();
    const homey = createHomeyMock();
    setHomeyClient(homey);
    renderDeviceDetailPowerSetup('spa');
    const dialog = control<MdDialog>('history-confirmation');
    vi.spyOn(dialog, 'show').mockImplementation(async () => { dialog.open = true; });
    vi.spyOn(dialog, 'close').mockImplementation(async (value = '') => {
      if (!dialog.open) return;
      dialog.returnValue = value;
      dialog.open = false;
      dialog.dispatchEvent(new Event('close'));
    });
    return { dialog, guidedDialog, homey, refresh };
  };

  beforeEach(() => {
    write.mockReset().mockResolvedValue({});
    accept({ ...configured, sourceReady: true });
  });

  it('warns on a different selection and offers import only after the saved meter is read back', async () => {
    const sources = [
      socket(), socket({ id: 'replacement', name: 'New socket', measuredPowerW: undefined }),
    ];
    accept({ ...configured, sourceReady: true }, sources);
    const { homey, guidedDialog, refresh } = openExternalSensors();

    expect(control('history').hidden).toBe(false);
    expect(control('source-change').hidden).toBe(true);
    expect(guidedDialog.querySelector('[data-setup="history-import"]')).toBeNull();
    select('source', 'replacement', detailId);
    expect(control('source-change').textContent).toContain('starts learning running power again');
    expect(control('source-change').hidden).toBe(false);
    expect(control('history').hidden).toBe(true);

    control('save').click();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(control('source-change').hidden).toBe(false);
    expect(control('history').hidden).toBe(true);

    accept({ ...configured, sourceId: 'replacement', sourceReady: true }, sources);
    renderDeviceDetailPowerSetup('spa');
    expect(control('source-change').hidden).toBe(true);
    expect(control('history').hidden).toBe(false);
    expect(homey.set).not.toHaveBeenCalled();
  });

  it('requires confirmation, waits for its result and refreshes the imported figure', async () => {
    const { dialog, homey, refresh } = openExternalSensors();
    homey.get.mockImplementationOnce((_key, callback) => callback(null, {
      kind: 'result', id: '00000000-0000-4000-8000-000000000000', outcome: 'history_unavailable',
    }));
    homey.set.mockImplementation((key, value, callback) => {
      const request = readDevicePowerHistoryImport(value);
      homey.__settingsStore[key] = { kind: 'result', id: request?.id, outcome: 'imported' };
      callback(null);
    });

    openImport();
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('throughout the previous hour');
    expect(homey.set).not.toHaveBeenCalled();
    control('history-cancel').click();
    expect(homey.set).not.toHaveBeenCalled();

    openImport();
    confirm();
    expect(control('history-import')).toHaveProperty('disabled', true);
    expect(control('history-status').textContent).toContain('Importing from meter history');

    await vi.waitFor(() => expect(control('history-status').textContent).toContain('Running power imported'));
    expect(homey.set).toHaveBeenCalledExactlyOnceWith(DEVICE_POWER_HISTORY_IMPORT, {
      kind: 'request', id: expect.any(String), deviceId: 'spa', sourceDeviceId: 'socket',
    }, expect.any(Function));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(control('history-import')).toHaveProperty('disabled', false);
  });

  it('discards an open confirmation when the device page closes', () => {
    const { dialog, homey } = openExternalSensors();
    openImport();

    renderDeviceDetailPowerSetup(undefined);
    expect(dialog.open).toBe(false);
    confirm();

    accept({ ...configured, sourceReady: false });
    renderDeviceDetailPowerSetup('spa');
    expect(control('history').hidden).toBe(true);
    accept({ ...configured, sourceReady: true });
    renderDeviceDetailPowerSetup('spa');
    expect(control('history').hidden).toBe(false);
    expect(homey.set).not.toHaveBeenCalled();
  });

  it('stops waiting when Homey does not answer the fresh setting read', async () => {
    const { homey, refresh } = openExternalSensors();
    homey.get.mockImplementation(() => {});

    vi.useFakeTimers();
    try {
      openImport();
      confirm();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(control('history-status').textContent).toContain('couldn’t confirm the import');
      expect(control('history-import')).toHaveProperty('disabled', false);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
